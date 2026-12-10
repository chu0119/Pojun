package server

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"net/http"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
)

// webuiLocales is the closed set of locale directories a multi-locale dist may
// hold, in the fixed order used wherever "first" matters (default choice,
// _next/static union, BuildWeb). Contract: docs/webui-serving-contract.md §7.
var webuiLocales = [...]string{"zh", "en", "ja", "ko"}

// webuiLangCookie carries the user's explicit locale choice.
const webuiLangCookie = "pojun_lang"

// webuiLocaleActive is the most recently constructed locale handler, or nil if
// the last constructed handler was a legacy single-export one. It is a pointer
// and not a once-set global because the dev stub rebuilds the handler on every
// webuiHandler() call; behaviour must follow the last one built.
var webuiLocaleActive atomic.Pointer[webuiLocaleHandler]

// webBuildFor is the web_build that /api/version reports for this request. In
// locale mode it is the build digest of the locale this request resolves to,
// by the same resolver the page request uses (cookie, Accept-Language,
// default). The browser sends the same cookie and Accept-Language on the
// fetch, so web_build equals the page's <meta name="pojun-build"> and
// /_pojun_build.txt; the client compares exactly those (main-content.tsx).
// Otherwise it is BuildWeb, the deployment digest.
//
// No Vary is needed on /api/version: the API middleware sends
// Cache-Control: no-store on everything under /api, so no cache keeps it.
func webBuildFor(r *http.Request) string {
	if h := webuiLocaleActive.Load(); h != nil {
		return h.pick(r).h.build
	}
	return BuildWeb
}

type webuiLocaleEntry struct {
	loc  string
	root fs.FS // dist/<loc>
	h    *webuiHandler
}

// webuiLocaleHandler fronts one webuiHandler per present locale and picks one
// per request. It adds no HTTP semantics of its own beyond Vary and the
// _next/static union; everything else is the sub-handler's contract.
type webuiLocaleHandler struct {
	entries []webuiLocaleEntry // present locales, in webuiLocales order
	def     *webuiLocaleEntry  // used when the request carries no usable signal
}

// newWebuiLocaleHandler serves a dist that holds one export per locale
// (dist/zh, dist/en, dist/ja, dist/ko). A locale counts only if its
// index.html is a regular file and its _next is a directory: a legacy
// single-export dist whose exported route /en/ happens to be named like a
// locale has the former but never the latter, so it keeps the legacy handler.
// With no locale at all this returns newWebuiHandler(root) itself:
// byte-identical behaviour, no extra headers, same BuildWeb.
func newWebuiLocaleHandler(root fs.FS) http.Handler {
	var entries []webuiLocaleEntry
	for _, loc := range webuiLocales {
		if !webuiFileExists(root, loc+"/index.html") || !webuiDirExists(root, loc+"/_next") {
			continue
		}
		sub, err := fs.Sub(root, loc)
		if err != nil {
			continue
		}
		entries = append(entries, webuiLocaleEntry{loc: loc, root: sub})
	}
	if len(entries) == 0 {
		webuiLocaleActive.Store(nil)
		return newWebuiHandler(root)
	}

	// newWebuiHandler overwrites the package-level BuildWeb on every call, so it
	// is set once afterwards from all locales' identities. Fixed order, so the
	// value does not depend on construction order; any locale's content change
	// changes it.
	sum := sha256.New()
	for i := range entries {
		e := &entries[i]
		e.h = newWebuiHandler(e.root)
		sum.Write([]byte(e.loc + "\x00" + e.h.build + "\x00"))
	}
	BuildWeb = hex.EncodeToString(sum.Sum(nil))[:16]

	h := &webuiLocaleHandler{entries: entries}
	if h.def = h.find("en"); h.def == nil {
		h.def = &h.entries[0]
	}
	webuiLocaleActive.Store(h)
	return h
}

func webuiFileExists(fsys fs.FS, name string) bool {
	fi, err := fs.Stat(fsys, name)
	return err == nil && fi.Mode().IsRegular()
}

func webuiDirExists(fsys fs.FS, name string) bool {
	fi, err := fs.Stat(fsys, name)
	return err == nil && fi.IsDir()
}

func (h *webuiLocaleHandler) find(loc string) *webuiLocaleEntry {
	for i := range h.entries {
		if h.entries[i].loc == loc {
			return &h.entries[i]
		}
	}
	return nil
}

func (h *webuiLocaleHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	e := h.pick(r)
	// Same cleaning as webuiHandler.ServeHTTP, so both agree on the path.
	p := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")

	// _next/static/** is content-addressed: a name means the same bytes in every
	// locale (the locale build tool asserts it). So these responses do not vary
	// by locale signal and carry no locale Vary at all: with Cookie in Vary a
	// cache would refetch a one-year immutable chunk whenever any cookie
	// changes. A document and its chunks can still be requested under different
	// signals (cookie changed in between), so a chunk the selected locale lacks
	// is served from the first locale that has it. Nothing else crosses locales.
	if strings.HasPrefix(p, "_next/static/") {
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) && !webuiFileExists(e.root, p) {
			for i := range h.entries {
				if webuiFileExists(h.entries[i].root, p) {
					e = &h.entries[i]
					break
				}
			}
		}
		e.h.ServeHTTP(w, r)
		return
	}

	vw := &webuiVaryWriter{ResponseWriter: w}
	e.h.ServeHTTP(vw, r)
	vw.addVary() // handler returned without writing: net/http will send an implicit 200
}

// pick resolves the locale: valid pojun_lang cookie, else Accept-Language,
// else the default. "Valid" means exactly one of the present locales.
func (h *webuiLocaleHandler) pick(r *http.Request) *webuiLocaleEntry {
	if c, err := r.Cookie(webuiLangCookie); err == nil { // first cookie of that name
		if e := h.find(c.Value); e != nil {
			return e
		}
	}
	if e := h.fromAcceptLanguage(r.Header.Values("Accept-Language")); e != nil {
		return e
	}
	return h.def
}

// fromAcceptLanguage returns the present locale that the header lines rank
// highest, or nil if none qualifies. Highest q wins, ties go to the range that
// came first. It makes a single pass and allocates nothing, so a 1 MB header
// of commas stays linear.
func (h *webuiLocaleHandler) fromAcceptLanguage(lines []string) *webuiLocaleEntry {
	var best *webuiLocaleEntry
	bestQ := 0.0 // q=0 means "not acceptable": it can never beat this start value
	for _, v := range lines {
		for len(v) > 0 {
			var rng string
			if i := strings.IndexByte(v, ','); i >= 0 {
				rng, v = v[:i], v[i+1:]
			} else {
				rng, v = v, ""
			}
			loc, q, ok := parseAcceptLanguageRange(rng)
			if !ok || q <= bestQ {
				continue
			}
			if e := h.find(loc); e != nil {
				best, bestQ = e, q
			}
		}
	}
	return best
}

// parseAcceptLanguageRange maps one range such as "zh-Hant;q=0.8" to one of
// webuiLocales by its primary subtag (before the first '-' or '_', ASCII
// case-insensitive) and its weight (default 1). Ranges that name no supported
// language, "*", empty ranges and ranges with an invalid q report ok=false.
func parseAcceptLanguageRange(s string) (loc string, q float64, ok bool) {
	tag, params, _ := strings.Cut(s, ";")
	tag = strings.TrimSpace(tag)
	if i := strings.IndexAny(tag, "-_"); i >= 0 {
		tag = tag[:i]
	}
	for _, l := range webuiLocales {
		if strings.EqualFold(tag, l) {
			loc = l
			break
		}
	}
	if loc == "" {
		return "", 0, false
	}
	q = 1
	for params != "" {
		var p string
		p, params, _ = strings.Cut(params, ";")
		k, v, found := strings.Cut(p, "=")
		if found && strings.EqualFold(strings.TrimSpace(k), "q") {
			if q, ok = parseQValue(strings.TrimSpace(v)); !ok {
				return "", 0, false
			}
		}
	}
	return loc, q, true
}

// parseQValue accepts digits and '.' only (no sign, exponent, NaN or Inf) in
// the range [0, 1].
func parseQValue(s string) (float64, bool) {
	for i := 0; i < len(s); i++ {
		if c := s[i]; (c < '0' || c > '9') && c != '.' {
			return 0, false
		}
	}
	f, err := strconv.ParseFloat(s, 64)
	return f, err == nil && f >= 0 && f <= 1
}

// webuiVaryWriter makes sure every response names the request headers the
// locale choice depended on. The sub-handlers call Header().Set("Vary",
// "Accept") on documents, which would overwrite anything set before delegating,
// so the tokens are merged at the first WriteHeader/Write, when the header map
// is final. Everything else, including http.ServeContent's Range/HEAD/304
// handling, passes through untouched.
type webuiVaryWriter struct {
	http.ResponseWriter
	done bool
}

func (v *webuiVaryWriter) addVary() {
	if v.done {
		return
	}
	v.done = true
	hdr := v.ResponseWriter.Header()
	var tokens []string
	for _, line := range hdr.Values("Vary") {
		for _, t := range strings.Split(line, ",") {
			if t = strings.TrimSpace(t); t != "" {
				tokens = append(tokens, t)
			}
		}
	}
	for _, want := range [...]string{"Cookie", "Accept-Language"} {
		if !slices.ContainsFunc(tokens, func(t string) bool { return strings.EqualFold(t, want) }) {
			tokens = append(tokens, want)
		}
	}
	hdr.Set("Vary", strings.Join(tokens, ", "))
}

func (v *webuiVaryWriter) WriteHeader(code int) {
	v.addVary()
	v.ResponseWriter.WriteHeader(code)
}

func (v *webuiVaryWriter) Write(b []byte) (int, error) {
	v.addVary()
	return v.ResponseWriter.Write(b)
}

// Unwrap lets http.NewResponseController reach the real writer's Flush,
// deadlines and hijacking.
func (v *webuiVaryWriter) Unwrap() http.ResponseWriter { return v.ResponseWriter }
