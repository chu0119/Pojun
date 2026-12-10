package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

var allWebuiLocales = []string{"zh", "en", "ja", "ko"}

// localeFixture lays out one export per locale under <loc>/, the shape the
// multi-locale build ships. Every locale gets distinguishable documents, a
// locale-specific chunk (x.js) and a byte-identical one (shared.js), the way
// real exports share content-addressed chunks.
func localeFixture(locs ...string) fstest.MapFS {
	page := func(title, body string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>` + title + `</title></head><body>` + body + `</body></html>`)}
	}
	m := fstest.MapFS{}
	for _, loc := range locs {
		m[loc+"/index.html"] = page("pojun", "DOC-"+loc)
		m[loc+"/404.html"] = page("404", "NF-"+loc)
		m[loc+"/login/index.html"] = page("login", "LOGIN-"+loc)
		m[loc+"/__next.index.txt"] = &fstest.MapFile{Data: []byte("rsc-" + loc)}
		m[loc+"/robots.txt"] = &fstest.MapFile{Data: []byte("robots-" + loc + "\n")}
		m[loc+"/_next/static/chunks/x.js"] = &fstest.MapFile{Data: []byte("console.log('x-" + loc + "')\n")}
		m[loc+"/_next/static/chunks/shared.js"] = &fstest.MapFile{Data: []byte("console.log('shared')\n")}
	}
	return m
}

// localeReq sends one request. kv is alternating header name/value pairs added
// with Add (not Set) so a test can send two Cookie or two Accept-Language lines.
func localeReq(h http.Handler, method, target string, kv ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, nil)
	for i := 0; i+1 < len(kv); i += 2 {
		r.Header.Add(kv[i], kv[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// wireHeader is the header block as it stood when WriteHeader ran, i.e. what a
// client receives. ResponseRecorder.Header() is the live map and would hide a
// Vary merge that happens after the status line was already sent.
func wireHeader(w *httptest.ResponseRecorder) http.Header { return w.Result().Header }

var localeDocRe = regexp.MustCompile(`<body>DOC-([a-z]{2})</body>`)

// docLocale returns which locale's home document a response carries.
func docLocale(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	m := localeDocRe.FindStringSubmatch(w.Body.String())
	if m == nil {
		t.Fatalf("response is not a locale home document: status=%d body=%q", w.Code, w.Body.String())
	}
	return m[1]
}

func varyTokens(h http.Header) []string {
	var out []string
	for _, line := range h.Values("Vary") {
		for _, tok := range strings.Split(line, ",") {
			if tok = strings.TrimSpace(tok); tok != "" {
				out = append(out, tok)
			}
		}
	}
	sort.Strings(out)
	return out
}

// expectedLocaleBuild recomputes one locale's build identity straight from the
// contract (docs/webui-serving-contract.md §3): sha256 over sorted
// "relpath \0 content \0", first 16 hex. It deliberately does not call
// buildWebuiIndex, so the test cannot agree with the code by construction.
func expectedLocaleBuild(fsys fstest.MapFS, loc string) string {
	prefix := loc + "/"
	var names []string
	for k := range fsys {
		if strings.HasPrefix(k, prefix) {
			names = append(names, strings.TrimPrefix(k, prefix))
		}
	}
	sort.Strings(names)
	h := sha256.New()
	for _, n := range names {
		h.Write([]byte(n))
		h.Write([]byte{0})
		h.Write(fsys[prefix+n].Data)
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

// expectedCombinedBuild is the multi-locale BuildWeb rule: for each present
// locale in the fixed order zh,en,ja,ko, "loc \0 build \0", sha256, 16 hex.
func expectedCombinedBuild(fsys fstest.MapFS) string {
	h := sha256.New()
	for _, loc := range allWebuiLocales {
		if _, ok := fsys[loc+"/index.html"]; !ok {
			continue
		}
		h.Write([]byte(loc + "\x00" + expectedLocaleBuild(fsys, loc) + "\x00"))
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

func cloneMapFS(src fstest.MapFS) fstest.MapFS {
	dst := fstest.MapFS{}
	for k, v := range src {
		dst[k] = &fstest.MapFile{Data: bytes.Clone(v.Data)}
	}
	return dst
}

func TestLocaleHandlerPicksCookie(t *testing.T) {
	h := newWebuiLocaleHandler(localeFixture(allWebuiLocales...))
	for _, loc := range allWebuiLocales {
		// The Accept-Language names a different locale: the cookie must win.
		other := "ko"
		if loc == "ko" {
			other = "ja"
		}
		w := localeReq(h, http.MethodGet, "/", "Cookie", "a=b; pojun_lang="+loc+"; c=d", "Accept-Language", other)
		if w.Code != http.StatusOK {
			t.Fatalf("cookie %s: status = %d", loc, w.Code)
		}
		if got := docLocale(t, w); got != loc {
			t.Errorf("cookie %s served the %s document", loc, got)
		}
		w = localeReq(h, http.MethodGet, "/login/", "Cookie", "pojun_lang="+loc)
		if !strings.Contains(w.Body.String(), "<body>LOGIN-"+loc+"</body>") {
			t.Errorf("cookie %s: /login/ is not the %s page: %q", loc, loc, w.Body.String())
		}
	}
}

func TestLocaleHandlerInvalidCookieFallsBack(t *testing.T) {
	h := newWebuiLocaleHandler(localeFixture(allWebuiLocales...))
	cases := []struct {
		name string
		kv   []string
		want string
	}{
		{"unknown value falls to Accept-Language", []string{"Cookie", "pojun_lang=xx", "Accept-Language", "ko"}, "ko"},
		{"unknown value, no other signal, default en", []string{"Cookie", "pojun_lang=xx"}, "en"},
		{"no signals at all", nil, "en"},
		{"other cookies only", []string{"Cookie", "lang=ja; theme=dark"}, "en"},
		{"case sensitive", []string{"Cookie", "pojun_lang=JA", "Accept-Language", "ko"}, "ko"},
		{"empty value", []string{"Cookie", "pojun_lang=", "Accept-Language", "ko"}, "ko"},
		{"full tag is not a locale", []string{"Cookie", "pojun_lang=ja-JP", "Accept-Language", "ko"}, "ko"},
		{"prefix is not a locale", []string{"Cookie", "pojun_lang=jax", "Accept-Language", "ko"}, "ko"},
		{"duplicate cookies: first valid wins", []string{"Cookie", "pojun_lang=ja; pojun_lang=ko"}, "ja"},
		{"duplicate cookies: first invalid is not skipped", []string{"Cookie", "pojun_lang=xx; pojun_lang=ko"}, "en"},
		{"duplicate cookie header lines: first wins", []string{"Cookie", "pojun_lang=ko", "Cookie", "pojun_lang=ja"}, "ko"},
		{"invalid cookie still lets Accept-Language pick a CJK locale", []string{"Cookie", "pojun_lang=xx", "Accept-Language", "zh-CN"}, "zh"},
	}
	for _, c := range cases {
		w := localeReq(h, http.MethodGet, "/", c.kv...)
		if w.Code != http.StatusOK {
			t.Errorf("%s: status = %d", c.name, w.Code)
			continue
		}
		if got := docLocale(t, w); got != c.want {
			t.Errorf("%s: served %s, want %s", c.name, got, c.want)
		}
	}
}

func TestLocaleHandlerAcceptLanguage(t *testing.T) {
	h := newWebuiLocaleHandler(localeFixture(allWebuiLocales...))
	cases := []struct{ header, want string }{
		// no usable range: default locale
		{"", "en"},
		{"fr, de", "en"},
		{"fr, *", "en"},
		{"*", "en"},
		// q ordering
		{"en;q=0.5, ja;q=0.9", "ja"},
		{"ja;q=0.1, ko;q=0.2", "ko"},
		{"fr, de;q=0.9, ja;q=0.1", "ja"},
		{"*;q=0.5, ko", "ko"},
		// q=0 means "not acceptable"
		{"ko;q=0, ja", "ja"},
		{"ko;q=0", "en"},
		{"ko;q=0.000, ja;q=0.001", "ja"},
		// primary subtag mapping
		{"zh-TW", "zh"},
		{"zh-Hant", "zh"},
		{"zh_TW", "zh"},
		{"ZH-hans-cn", "zh"},
		{"zh-CN,zh;q=0.9,en;q=0.8", "zh"},
		{"JA-jp", "ja"},
		{"ko-KR", "ko"},
		{"KO", "ko"},
		// a longer word that merely starts like a locale code is not that locale
		{"korean, ja;q=0.1", "ja"},
		{"jaxx, ko;q=0.1", "ko"},
		{"zho, ko;q=0.1", "ko"},
		// ties keep header order
		{"ko, ja", "ko"},
		{"ja;q=0.5, ko;q=0.5", "ja"},
		{"ko;q=0.8, ja;q=0.8, zh;q=0.8", "ko"},
		{"ja, ko;q=1.0", "ja"},
		{"ko;q=1, ja;q=1.000", "ko"},
		// malformed ranges are ignored, the rest still counts
		{"ja;q=abc, ko;q=0.1", "ko"},
		{"ja;q=1.5, ko;q=0.1", "ko"},
		{"ja;q=NaN, ko;q=0.1", "ko"},
		{"ja;q=, ko;q=0.1", "ko"},
		{"ja;q=1e-1, ko;q=0.1", "ko"},
		{";q=0.9, ko;q=0.1", "ko"},
		{",,, ja", "ja"},
		{"ja ko, zh;q=0.1", "zh"},
		// whitespace and parameter-name case
		{" ja ; q=0.2 , ko ; q=0.9 ", "ko"},
		{"JA;Q=0.9, ko;q=0.4", "ja"},
	}
	for _, c := range cases {
		w := localeReq(h, http.MethodGet, "/", "Accept-Language", c.header)
		if got := docLocale(t, w); got != c.want {
			t.Errorf("Accept-Language %q served %s, want %s", c.header, got, c.want)
		}
	}

	// The header may be sent as several lines; they are one list.
	w := localeReq(h, http.MethodGet, "/", "Accept-Language", "ko;q=0.5", "Accept-Language", "ja;q=0.9")
	if got := docLocale(t, w); got != "ja" {
		t.Errorf("two Accept-Language lines served %s, want ja", got)
	}
	w = localeReq(h, http.MethodGet, "/", "Accept-Language", "ko", "Accept-Language", "ja")
	if got := docLocale(t, w); got != "ko" {
		t.Errorf("tie across two Accept-Language lines served %s, want ko (first line)", got)
	}
}

// A request header can be about 1 MB. Parsing must stay linear and must not
// build a list of ranges; zero allocations proves no per-range state exists.
func TestLocaleHandlerAcceptLanguageHugeHeader(t *testing.T) {
	h := newWebuiLocaleHandler(localeFixture(allWebuiLocales...))
	root, ok := h.(*webuiLocaleHandler)
	if !ok {
		t.Fatalf("locale dist produced %T, want *webuiLocaleHandler", h)
	}
	for _, huge := range []string{
		strings.Repeat(",", 1<<20),
		strings.Repeat(" ", 1<<20),
		strings.Repeat("fr;q=0.5,", 1<<17),
	} {
		vals := []string{huge}
		if e := root.fromAcceptLanguage(vals); e != nil {
			t.Fatalf("no acceptable range, got locale %s", e.loc)
		}
		if n := testing.AllocsPerRun(3, func() { root.fromAcceptLanguage(vals) }); n != 0 {
			t.Errorf("parsing %d bytes allocated %v times per run, want 0", len(huge), n)
		}
	}
	w := localeReq(h, http.MethodGet, "/", "Accept-Language", strings.Repeat(",", 1<<20)+"ja")
	if got := docLocale(t, w); got != "ja" {
		t.Errorf("1 MB of commas then ja served %s, want ja", got)
	}
}

func TestLocaleHandlerPartialLocales(t *testing.T) {
	// A dev dist may carry only some locales. Only the present ones are routable.
	h := newWebuiLocaleHandler(localeFixture("en", "ja"))
	cases := []struct {
		name string
		kv   []string
		want string
	}{
		{"absent locale cookie is invalid, default en", []string{"Cookie", "pojun_lang=zh"}, "en"},
		{"absent locale cookie falls to Accept-Language", []string{"Cookie", "pojun_lang=zh", "Accept-Language", "ja"}, "ja"},
		{"absent locale in Accept-Language is skipped", []string{"Accept-Language", "zh, ko;q=0.9, ja;q=0.1"}, "ja"},
		{"only absent locales requested", []string{"Accept-Language", "ko, zh"}, "en"},
		{"present locale by cookie", []string{"Cookie", "pojun_lang=ja"}, "ja"},
	}
	for _, c := range cases {
		if got := docLocale(t, localeReq(h, http.MethodGet, "/", c.kv...)); got != c.want {
			t.Errorf("en+ja, %s: served %s, want %s", c.name, got, c.want)
		}
	}

	// Without en the default is the first present locale in the order zh,en,ja,ko.
	h = newWebuiLocaleHandler(localeFixture("ko", "ja"))
	for _, c := range []struct {
		name string
		kv   []string
		want string
	}{
		{"no signals", nil, "ja"},
		{"absent locale requested", []string{"Accept-Language", "zh, en;q=0.9"}, "ja"},
		{"present locale requested", []string{"Accept-Language", "ko"}, "ko"},
	} {
		if got := docLocale(t, localeReq(h, http.MethodGet, "/", c.kv...)); got != c.want {
			t.Errorf("ko+ja, %s: served %s, want %s", c.name, got, c.want)
		}
	}
	h = newWebuiLocaleHandler(localeFixture("zh"))
	if got := docLocale(t, localeReq(h, http.MethodGet, "/", "Accept-Language", "en", "Cookie", "pojun_lang=ja")); got != "zh" {
		t.Errorf("zh only: served %s, want zh", got)
	}

	// A locale directory counts only with its own index.html: ja has a 404 page
	// and chunks but no home document, so ja is not routable.
	fx := localeFixture("en", "ko")
	fx["ja/404.html"] = &fstest.MapFile{Data: []byte("<html><body>NF-ja</body></html>")}
	fx["ja/_next/static/chunks/ja-only.js"] = &fstest.MapFile{Data: []byte("ja")}
	h = newWebuiLocaleHandler(fx)
	if got := docLocale(t, localeReq(h, http.MethodGet, "/", "Cookie", "pojun_lang=ja")); got != "en" {
		t.Errorf("ja without index.html served %s, want en", got)
	}
	if w := localeReq(h, http.MethodGet, "/_next/static/chunks/ja-only.js", "Cookie", "pojun_lang=en"); w.Code != http.StatusNotFound {
		t.Errorf("chunk of a non-routable locale dir = %d, want 404", w.Code)
	}
}

func TestLocaleHandlerBuildIDPerLocale(t *testing.T) {
	fx := localeFixture(allWebuiLocales...)
	h := newWebuiLocaleHandler(fx)
	metaRe := regexp.MustCompile(`<meta name="pojun-build" content="([0-9a-f]{16})">`)

	seen := map[string]string{}
	for _, loc := range allWebuiLocales {
		want := expectedLocaleBuild(fx, loc)
		w := localeReq(h, http.MethodGet, "/_pojun_build.txt", "Cookie", "pojun_lang="+loc)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: /_pojun_build.txt = %d", loc, w.Code)
		}
		if got := strings.TrimSpace(w.Body.String()); got != want {
			t.Errorf("%s: /_pojun_build.txt = %q, want that locale's digest %q", loc, got, want)
		}
		if got := wireHeader(w).Get("ETag"); got != `"`+want+`"` {
			t.Errorf("%s: ETag = %q, want %q", loc, got, `"`+want+`"`)
		}
		// The page the client booted from must agree with the file it polls.
		doc := localeReq(h, http.MethodGet, "/", "Cookie", "pojun_lang="+loc)
		m := metaRe.FindStringSubmatch(doc.Body.String())
		if m == nil || m[1] != want {
			t.Errorf("%s: <meta pojun-build> = %v, want %q", loc, m, want)
		}
		if prev, dup := seen[want]; dup {
			t.Errorf("%s and %s share build id %s", loc, prev, want)
		}
		seen[want] = loc
	}

	// A validator from one locale must not satisfy another locale's poll: that
	// would let a ja tab keep an en id (or the reverse) and mask staleness.
	ja := localeReq(h, http.MethodGet, "/_pojun_build.txt", "Cookie", "pojun_lang=ja")
	w := localeReq(h, http.MethodGet, "/_pojun_build.txt", "Cookie", "pojun_lang=en", "If-None-Match", wireHeader(ja).Get("ETag"))
	if w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != expectedLocaleBuild(fx, "en") {
		t.Errorf("en poll with ja's ETag = %d %q, want 200 with en's id", w.Code, w.Body.String())
	}
}

func TestLocaleHandlerVary(t *testing.T) {
	h := newWebuiLocaleHandler(localeFixture(allWebuiLocales...))
	docVary := []string{"Accept", "Accept-Language", "Cookie"}
	otherVary := []string{"Accept-Language", "Cookie"}
	// Content-addressed chunks do not vary by locale signal: a Cookie token
	// would make caches refetch one-year immutable files on any cookie change.
	var noVary []string
	cases := []struct {
		name       string
		method     string
		target     string
		extra      []string
		revalidate bool // send If-None-Match from a prior GET of the same target
		status     int
		want       []string // nil: no Vary header at all
	}{
		{"document", "GET", "/", nil, false, 200, docVary},
		{"nested document", "GET", "/login/", nil, false, 200, docVary},
		{"document HEAD", "HEAD", "/", nil, false, 200, docVary},
		{"document 304", "GET", "/", nil, true, 304, docVary},
		{"missing document (404 page)", "GET", "/no-such-route/", nil, false, 404, docVary},
		{"immutable asset", "GET", "/_next/static/chunks/x.js", nil, false, 200, noVary},
		{"immutable asset 304", "GET", "/_next/static/chunks/x.js", nil, true, 304, noVary},
		{"immutable asset range", "GET", "/_next/static/chunks/x.js", []string{"Range", "bytes=0-3"}, false, 206, noVary},
		{"immutable asset HEAD", "HEAD", "/_next/static/chunks/x.js", nil, false, 200, noVary},
		{"shared chunk", "GET", "/_next/static/chunks/shared.js", nil, false, 200, noVary},
		{"static path that cleans into _next/static", "GET", "/foo/../_next/static/chunks/x.js", nil, false, 200, noVary},
		{"static-looking path that cleans out of _next/static", "GET", "/_next/static/../../robots.txt", nil, false, 200, otherVary},
		{"_next but not static", "GET", "/_next/other/gone.js", nil, false, 404, otherVary},
		{"nested _next/static is not the content-addressed prefix", "GET", "/x/_next/static/y.js", nil, false, 404, otherVary},
		{"RSC payload", "GET", "/__next.index.txt", nil, false, 200, otherVary},
		{"RSC payload 304", "GET", "/__next.index.txt", nil, true, 304, otherVary},
		{"plain asset", "GET", "/robots.txt", nil, false, 200, otherVary},
		{"build id", "GET", "/_pojun_build.txt", nil, false, 200, otherVary},
		{"build id HEAD", "HEAD", "/_pojun_build.txt", nil, false, 200, otherVary},
		{"build id 304", "GET", "/_pojun_build.txt", nil, true, 304, otherVary},
		{"missing chunk", "GET", "/_next/static/chunks/gone.js", nil, false, 404, noVary},
		{"missing asset", "GET", "/missing.png", nil, false, 404, otherVary},
		{"POST document", "POST", "/", nil, false, 405, otherVary},
		{"DELETE chunk", "DELETE", "/_next/static/chunks/x.js", nil, false, 405, noVary},
		{"POST non-static asset", "POST", "/robots.txt", nil, false, 405, otherVary},
	}
	// With and without a locale signal: Vary describes what the response may
	// depend on, so it must not depend on which signal was present.
	for _, cookie := range [][]string{nil, {"Cookie", "pojun_lang=ja"}} {
		for _, c := range cases {
			kv := append(slices.Clone(cookie), c.extra...)
			if c.revalidate {
				first := localeReq(h, "GET", c.target, cookie...)
				kv = append(kv, "If-None-Match", wireHeader(first).Get("ETag"))
			}
			w := localeReq(h, c.method, c.target, kv...)
			if w.Code != c.status {
				t.Errorf("%s (cookie %v): status = %d, want %d", c.name, cookie, w.Code, c.status)
			}
			raw := wireHeader(w).Values("Vary")
			if got := varyTokens(wireHeader(w)); !slices.Equal(got, c.want) {
				t.Errorf("%s (cookie %v): Vary tokens = %v, want %v (raw %q)", c.name, cookie, got, c.want, raw)
			}
			if c.want == nil && len(raw) != 0 {
				t.Errorf("%s (cookie %v): Vary = %q, want the header absent", c.name, cookie, raw)
			}
			// Documents keep exactly what they had: the sub-handler's Accept
			// first, then the locale tokens, on one line.
			if slices.Equal(c.want, docVary) && !slices.Equal(raw, []string{"Accept, Cookie, Accept-Language"}) {
				t.Errorf("%s (cookie %v): Vary = %q, want exactly [\"Accept, Cookie, Accept-Language\"]", c.name, cookie, raw)
			}
		}
	}
}

// The Vary merge sits between the sub-handler and http.ServeContent; it must
// not change what ServeContent does with ranges, HEAD and validators.
func TestLocaleHandlerKeepsRangeHeadAndConditional(t *testing.T) {
	fx := localeFixture(allWebuiLocales...)
	h := newWebuiLocaleHandler(fx)
	ck := []string{"Cookie", "pojun_lang=ja"}
	const chunk = "/_next/static/chunks/x.js"
	body := "console.log('x-ja')\n"

	w := localeReq(h, http.MethodGet, chunk, append(slices.Clone(ck), "Range", "bytes=0-3")...)
	if w.Code != http.StatusPartialContent || w.Body.String() != "cons" {
		t.Errorf("Range = %d %q, want 206 \"cons\"", w.Code, w.Body.String())
	}
	if got := wireHeader(w).Get("Content-Range"); got != "bytes 0-3/"+strconv.Itoa(len(body)) {
		t.Errorf("Content-Range = %q", got)
	}

	w = localeReq(h, http.MethodHead, chunk, ck...)
	if w.Code != http.StatusOK || w.Body.Len() != 0 {
		t.Errorf("HEAD = %d with %d body bytes, want 200 and none", w.Code, w.Body.Len())
	}
	if got := wireHeader(w).Get("Content-Length"); got != strconv.Itoa(len(body)) {
		t.Errorf("HEAD Content-Length = %q, want %d", got, len(body))
	}

	w = localeReq(h, http.MethodGet, chunk, ck...)
	if w.Code != http.StatusOK || w.Body.String() != body {
		t.Fatalf("GET = %d %q", w.Code, w.Body.String())
	}
	w = localeReq(h, http.MethodGet, chunk, append(slices.Clone(ck), "If-None-Match", wireHeader(w).Get("ETag"))...)
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
		t.Errorf("If-None-Match = %d with %d body bytes, want 304 and none", w.Code, w.Body.Len())
	}
}

func TestLocaleHandlerVaryWriterUnwrap(t *testing.T) {
	rec := httptest.NewRecorder()
	vw := &webuiVaryWriter{ResponseWriter: rec}
	if got := vw.Unwrap(); got != http.ResponseWriter(rec) {
		t.Fatalf("Unwrap() = %v, want the wrapped writer", got)
	}
	// http.ResponseController walks Unwrap to reach optional interfaces.
	if err := http.NewResponseController(vw).Flush(); err != nil {
		t.Fatalf("ResponseController.Flush through the wrapper: %v", err)
	}
	if !rec.Flushed {
		t.Error("Flush did not reach the underlying writer")
	}
}

func TestLocaleHandlerStaticAssetImmutableCache(t *testing.T) {
	h := newWebuiLocaleHandler(localeFixture(allWebuiLocales...))
	for _, loc := range allWebuiLocales {
		ck := []string{"Cookie", "pojun_lang=" + loc}
		for _, target := range []string{"/_next/static/chunks/x.js", "/_next/static/chunks/shared.js"} {
			w := localeReq(h, http.MethodGet, target, ck...)
			if w.Code != http.StatusOK {
				t.Fatalf("%s GET %s = %d", loc, target, w.Code)
			}
			if cc := wireHeader(w).Get("Cache-Control"); cc != "public, max-age=31536000, immutable" {
				t.Errorf("%s GET %s Cache-Control = %q", loc, target, cc)
			}
			if ct := wireHeader(w).Get("Content-Type"); ct != "text/javascript; charset=utf-8" {
				t.Errorf("%s GET %s Content-Type = %q", loc, target, ct)
			}
			if v := wireHeader(w).Values("Vary"); len(v) != 0 {
				t.Errorf("%s GET %s Vary = %q, want none on a content-addressed chunk", loc, target, v)
			}
		}
		// The locale-specific chunk is that locale's bytes.
		if got := localeReq(h, http.MethodGet, "/_next/static/chunks/x.js", ck...).Body.String(); got != "console.log('x-"+loc+"')\n" {
			t.Errorf("%s x.js body = %q", loc, got)
		}
		// Not everything is immutable: only _next/static is content-addressed.
		for _, target := range []string{"/robots.txt", "/__next.index.txt"} {
			w := localeReq(h, http.MethodGet, target, ck...)
			if cc := wireHeader(w).Get("Cache-Control"); cc != "no-cache" {
				t.Errorf("%s GET %s Cache-Control = %q, want no-cache", loc, target, cc)
			}
		}
		if w := localeReq(h, http.MethodGet, "/", ck...); wireHeader(w).Get("Cache-Control") != "no-cache" {
			t.Errorf("%s document Cache-Control = %q, want no-cache", loc, wireHeader(w).Get("Cache-Control"))
		}
	}
}

func TestLocaleHandlerStaticFallsBackAcrossLocales(t *testing.T) {
	fx := localeFixture(allWebuiLocales...)
	add := func(name, data string) { fx[name] = &fstest.MapFile{Data: []byte(data)} }
	add("ja/_next/static/chunks/only-ja.js", "ONLY-JA")
	add("ja/_next/static/chunks/in-ja-ko.js", "JA-COPY")
	add("ko/_next/static/chunks/in-ja-ko.js", "KO-COPY")
	add("zh/_next/static/chunks/in-zh-ja.js", "ZH-COPY")
	add("ja/_next/static/chunks/in-zh-ja.js", "JA-COPY-2")
	add("ja/_next/static/media/f.woff2", "FONT-JA")
	add("ja/_next/static/dirx/f.js", "x")
	// Things that must never cross locales.
	add("ja/_next/other/only-ja.js", "NOT-STATIC")
	add("ja/only-ja.png", "PNG-JA")
	add("ja/only-ja/index.html", "<html><body>DOC-ONLY-JA</body></html>")
	add("ja/__next.only-ja.txt", "RSC-ONLY-JA")
	add("ja/x/_next/static/y.js", "NESTED")
	h := newWebuiLocaleHandler(fx)

	const immutable = "public, max-age=31536000, immutable"
	hits := []struct {
		name, cookie, target, body string
	}{
		{"chunk only in ja, en selected", "en", "/_next/static/chunks/only-ja.js", "ONLY-JA"},
		{"chunk only in ja, no signals", "", "/_next/static/chunks/only-ja.js", "ONLY-JA"},
		{"font only in ja", "ko", "/_next/static/media/f.woff2", "FONT-JA"},
		{"selected locale wins when it has the chunk", "ko", "/_next/static/chunks/in-ja-ko.js", "KO-COPY"},
		{"first locale in zh,en,ja,ko order, not the nearest", "ko", "/_next/static/chunks/in-zh-ja.js", "ZH-COPY"},
		{"first such locale when selected lacks it", "en", "/_next/static/chunks/in-ja-ko.js", "JA-COPY"},
	}
	for _, c := range hits {
		var kv []string
		if c.cookie != "" {
			kv = []string{"Cookie", "pojun_lang=" + c.cookie}
		}
		w := localeReq(h, http.MethodGet, c.target, kv...)
		if w.Code != http.StatusOK || w.Body.String() != c.body {
			t.Errorf("%s: GET %s = %d %q, want 200 %q", c.name, c.target, w.Code, w.Body.String(), c.body)
			continue
		}
		if cc := wireHeader(w).Get("Cache-Control"); cc != immutable {
			t.Errorf("%s: Cache-Control = %q, want %q", c.name, cc, immutable)
		}
		if v := wireHeader(w).Values("Vary"); len(v) != 0 {
			t.Errorf("%s: Vary = %q, want none on a chunk (also when served from another locale)", c.name, v)
		}
		// Revalidating a crossed-locale chunk: 304, still no Vary.
		if rv := localeReq(h, http.MethodGet, c.target, append(slices.Clone(kv), "If-None-Match", wireHeader(w).Get("ETag"))...); rv.Code != http.StatusNotModified || len(rv.Result().Header.Values("Vary")) != 0 {
			t.Errorf("%s: revalidation = %d Vary %q, want 304 and none", c.name, rv.Code, rv.Result().Header.Values("Vary"))
		}
		if hd := localeReq(h, http.MethodHead, c.target, kv...); hd.Code != http.StatusOK || hd.Body.Len() != 0 {
			t.Errorf("%s: HEAD = %d with %d body bytes", c.name, hd.Code, hd.Body.Len())
		}
	}

	// Missing everywhere, or not under _next/static/: the selected locale's own 404.
	misses := []string{
		"/_next/static/chunks/nowhere.js", // nobody has it
		"/_next/other/only-ja.js",         // _next/ but not _next/static/
		"/only-ja.png",                    // plain asset
		"/__next.only-ja.txt",             // RSC payload is locale-specific
		"/x/_next/static/y.js",            // nested, not the content-addressed prefix
		"/_next/static/dirx",              // a directory in ja is not a file
		"/_next/static/chunks",            // directory in every locale
		"/_next/static/../../only-ja.png", // cleans to /only-ja.png
	}
	for _, target := range misses {
		w := localeReq(h, http.MethodGet, target, "Cookie", "pojun_lang=en")
		if w.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d %q, want 404", target, w.Code, w.Body.String())
			continue
		}
		if cc := wireHeader(w).Get("Cache-Control"); cc != "no-store" {
			t.Errorf("GET %s Cache-Control = %q, want no-store", target, cc)
		}
		if ct := wireHeader(w).Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
			t.Errorf("GET %s Content-Type = %q, want text/plain", target, ct)
		}
		if strings.Contains(w.Body.String(), "JA") {
			t.Errorf("GET %s leaked another locale's content: %q", target, w.Body.String())
		}
		// Only a cleaned path under _next/static/ is exempt from the locale Vary,
		// including its 404 (a miss there is a miss in every locale).
		wantVary := []string{"Accept-Language", "Cookie"}
		if strings.HasPrefix(target, "/_next/static/") && !strings.Contains(target, "..") {
			wantVary = nil
		}
		if got := varyTokens(wireHeader(w)); !slices.Equal(got, wantVary) {
			t.Errorf("GET %s 404 Vary tokens = %v, want %v", target, got, wantVary)
		}
	}

	// A document of another locale is a 404 page of the selected one.
	w := localeReq(h, http.MethodGet, "/only-ja/", "Cookie", "pojun_lang=en")
	if w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "NF-en") || strings.Contains(w.Body.String(), "ONLY-JA") {
		t.Errorf("other locale's document = %d %q, want en's 404 page", w.Code, w.Body.String())
	}
	if w := localeReq(h, http.MethodGet, "/only-ja/", "Cookie", "pojun_lang=ja"); w.Code != http.StatusOK {
		t.Errorf("the same document under its own locale = %d, want 200", w.Code)
	}
}

func TestLocaleHandlerCrossLocalePathDoesNotLeak(t *testing.T) {
	h := newWebuiLocaleHandler(localeFixture(allWebuiLocales...))
	// A locale directory name in the URL resolves inside the selected locale's
	// dir, where it does not exist. It must never reach a sibling dir.
	for _, target := range []string{
		"/ja/index.html",
		"/ja/",
		"/ja",
		"/ja/login/index.html",
		"/en/index.html",
		"/ja/_next/static/chunks/x.js",
		"/../ja/index.html",
		"/%2e%2e/ja/index.html",
		"/en/../ja/index.html",
		"/_next/static/../../ja/robots.txt",
	} {
		w := localeReq(h, http.MethodGet, target, "Cookie", "pojun_lang=en")
		// "/en/../ja/index.html" etc. clean to a path that is relative to the
		// selected locale, so a few of these are legitimately that locale's
		// own file; none may be ja's.
		body := w.Body.String()
		if strings.Contains(body, "DOC-ja") || strings.Contains(body, "LOGIN-ja") || strings.Contains(body, "x-ja") || strings.Contains(body, "robots-ja") {
			t.Errorf("GET %s with en cookie leaked ja content: %q", target, body)
		}
	}
	for _, target := range []string{"/ja/index.html", "/ja/", "/en/index.html", "/ja/login/index.html", "/ja/_next/static/chunks/x.js"} {
		w := localeReq(h, http.MethodGet, target, "Cookie", "pojun_lang=en")
		if w.Code != http.StatusNotFound {
			t.Errorf("GET %s with en cookie = %d, want 404", target, w.Code)
		}
	}
	w := localeReq(h, http.MethodGet, "/ja/index.html", "Cookie", "pojun_lang=en")
	if !strings.Contains(w.Body.String(), "<body>NF-en</body>") {
		t.Errorf("/ja/index.html under en should be en's 404 page, got %q", w.Body.String())
	}
	w = localeReq(h, http.MethodGet, "/en/index.html", "Accept-Language", "ja")
	if w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "<body>NF-ja</body>") {
		t.Errorf("/en/index.html under ja = %d %q, want ja's 404 page", w.Code, w.Body.String())
	}
}

func TestLocaleHandlerBuildWebCombined(t *testing.T) {
	fx := localeFixture(allWebuiLocales...)
	BuildWeb = ""
	newWebuiLocaleHandler(fx)
	want := expectedCombinedBuild(fx)
	if BuildWeb != want {
		t.Fatalf("BuildWeb = %q, want the combined digest %q", BuildWeb, want)
	}
	if !regexp.MustCompile(`^[0-9a-f]{16}$`).MatchString(BuildWeb) {
		t.Errorf("BuildWeb = %q, want 16 hex chars", BuildWeb)
	}
	for _, loc := range allWebuiLocales {
		if BuildWeb == expectedLocaleBuild(fx, loc) {
			t.Errorf("BuildWeb equals the %s per-locale id; it must identify the whole tree", loc)
		}
	}

	// Deterministic.
	BuildWeb = ""
	newWebuiLocaleHandler(fx)
	if BuildWeb != want {
		t.Errorf("second construction: BuildWeb = %q, want %q", BuildWeb, want)
	}

	// Any one locale's content changing changes it.
	for _, loc := range allWebuiLocales {
		changed := cloneMapFS(fx)
		changed[loc+"/_next/static/chunks/x.js"] = &fstest.MapFile{Data: []byte("changed-" + loc)}
		BuildWeb = ""
		newWebuiLocaleHandler(changed)
		if BuildWeb == want {
			t.Errorf("changing a %s file kept BuildWeb %q", loc, want)
		}
		if BuildWeb != expectedCombinedBuild(changed) {
			t.Errorf("changing a %s file: BuildWeb = %q, want %q", loc, BuildWeb, expectedCombinedBuild(changed))
		}
	}

	// A partial dist is hashed over the present locales only, in the fixed
	// order, whatever order the map was filled in.
	partial := localeFixture("ko", "en", "ja")
	BuildWeb = ""
	newWebuiLocaleHandler(partial)
	if BuildWeb != expectedCombinedBuild(partial) {
		t.Errorf("partial dist BuildWeb = %q, want %q", BuildWeb, expectedCombinedBuild(partial))
	}
	if BuildWeb == want {
		t.Error("partial and full dist share a BuildWeb")
	}

	// No locale directories: BuildWeb is exactly the legacy handler's identity.
	BuildWeb = ""
	legacy := newWebuiLocaleHandler(testWebuiFS())
	if got := strings.TrimSpace(localeReq(legacy, http.MethodGet, "/_pojun_build.txt").Body.String()); BuildWeb == "" || BuildWeb != got {
		t.Errorf("legacy layout: BuildWeb = %q, want the handler's /_pojun_build.txt %q", BuildWeb, got)
	}

	// Per-locale ids are untouched by all of this: the page and /_pojun_build.txt
	// keep reporting their own locale's digest (see TestLocaleHandlerBuildIDPerLocale).
	h := newWebuiLocaleHandler(fx)
	if got := strings.TrimSpace(localeReq(h, http.MethodGet, "/_pojun_build.txt", "Cookie", "pojun_lang=ko").Body.String()); got != expectedLocaleBuild(fx, "ko") {
		t.Errorf("ko /_pojun_build.txt = %q, want %q", got, expectedLocaleBuild(fx, "ko"))
	}
}

// With no locale directories nothing about the handler may change: same status,
// same header map, same bytes, and the same BuildWeb the old code produced.
func TestLegacyLayoutUnchanged(t *testing.T) {
	fx := testWebuiFS()
	legacy := newWebuiHandler(fx)
	h := newWebuiLocaleHandler(fx)

	if !regexp.MustCompile(`^[0-9a-f]{16}$`).MatchString(BuildWeb) || BuildWeb != legacy.build {
		t.Errorf("BuildWeb = %q, want the legacy handler's identity %q", BuildWeb, legacy.build)
	}

	docETag := wireHeader(localeReq(legacy, http.MethodGet, "/")).Get("ETag")
	reqs := []struct {
		method, target string
		extra          []string
	}{
		{"GET", "/", nil},
		{"GET", "/login/", nil},
		{"HEAD", "/", nil},
		{"GET", "/", []string{"If-None-Match", docETag}},
		{"GET", "/_next/static/chunks/a.js", nil},
		{"GET", "/_next/static/chunks/a.js", []string{"Range", "bytes=0-3"}},
		{"GET", "/robots.txt", nil},
		{"GET", "/dashboard/index.txt", nil},
		{"GET", "/_pojun_build.txt", nil},
		{"GET", "/no-such-route/", nil},
		{"GET", "/_next/static/chunks/gone.js", nil},
		{"POST", "/", nil},
	}
	// Locale signals must not matter either: a wrapper that only kicks in when
	// a cookie or Accept-Language is present would pass the bare requests.
	signals := [][]string{nil, {"Cookie", "pojun_lang=ja", "Accept-Language", "ko"}}
	for _, sig := range signals {
		for _, rq := range reqs {
			kv := append(slices.Clone(sig), rq.extra...)
			a := localeReq(legacy, rq.method, rq.target, kv...)
			b := localeReq(h, rq.method, rq.target, kv...)
			if a.Code != b.Code {
				t.Errorf("%s %s %v: status %d != legacy %d", rq.method, rq.target, sig, b.Code, a.Code)
			}
			if !reflect.DeepEqual(wireHeader(a), wireHeader(b)) {
				t.Errorf("%s %s %v: headers differ\n got  %v\n want %v", rq.method, rq.target, sig, wireHeader(b), wireHeader(a))
			}
			if !bytes.Equal(a.Body.Bytes(), b.Body.Bytes()) {
				t.Errorf("%s %s %v: body differs", rq.method, rq.target, sig)
			}
		}
	}

	// Nothing is added: documents keep exactly Vary: Accept, assets none.
	if got := wireHeader(localeReq(h, "GET", "/")).Values("Vary"); !slices.Equal(got, []string{"Accept"}) {
		t.Errorf("legacy document Vary = %q, want exactly [Accept]", got)
	}
	if got := wireHeader(localeReq(h, "GET", "/_next/static/chunks/a.js")).Values("Vary"); len(got) != 0 {
		t.Errorf("legacy asset Vary = %q, want none", got)
	}
}

// A route that merely shares a locale's name is not a locale layout. Only a
// real <loc>/index.html file switches the handler into locale mode.
func TestLegacyLayoutWithRouteNamedLikeLocale(t *testing.T) {
	fx := testWebuiFS()
	page := func(body string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(`<!DOCTYPE html><html><head><title>t</title></head><body>` + body + `</body></html>`)}
	}
	fx["en/about/index.html"] = page("en-about")
	fx["ja/page.html"] = page("ja-page")
	fx["ko/index.txt"] = &fstest.MapFile{Data: []byte("rsc")}
	fx["zh/_next/static/chunks/z.js"] = &fstest.MapFile{Data: []byte("z")}
	// index.html as a directory is not a document either.
	fx["zh/index.html/child.txt"] = &fstest.MapFile{Data: []byte("c")}

	legacy := newWebuiHandler(fx)
	h := newWebuiLocaleHandler(fx)

	w := localeReq(h, http.MethodGet, "/", "Cookie", "pojun_lang=ja", "Accept-Language", "ko")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), ">root<") {
		t.Fatalf("/ = %d %q, want the legacy root document", w.Code, w.Body.String())
	}
	for _, target := range []string{"/", "/en/about/", "/ja/page.html", "/ko/index.txt", "/zh/_next/static/chunks/z.js", "/login/", "/nope/", "/_pojun_build.txt"} {
		a := localeReq(legacy, http.MethodGet, target, "Cookie", "pojun_lang=ja")
		b := localeReq(h, http.MethodGet, target, "Cookie", "pojun_lang=ja")
		if a.Code != b.Code || !reflect.DeepEqual(wireHeader(a), wireHeader(b)) || !bytes.Equal(a.Body.Bytes(), b.Body.Bytes()) {
			t.Errorf("GET %s differs from the legacy handler: %d vs %d", target, b.Code, a.Code)
		}
	}
	if w := localeReq(h, http.MethodGet, "/en/about/"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "en-about") {
		t.Errorf("/en/about/ = %d %q, want the route's own document", w.Code, w.Body.String())
	}
	if got := wireHeader(localeReq(h, "GET", "/")).Values("Vary"); !slices.Equal(got, []string{"Accept"}) {
		t.Errorf("Vary = %q, want exactly [Accept] (no locale tokens in legacy mode)", got)
	}
	if BuildWeb != legacy.build {
		t.Errorf("BuildWeb = %q, want legacy identity %q", BuildWeb, legacy.build)
	}
}

// versionWebBuild calls the real /api/version handler the way the browser does:
// same cookie and Accept-Language as the page request, nothing else.
func versionWebBuild(t *testing.T, kv ...string) string {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, "/api/version", nil)
	for i := 0; i+1 < len(kv); i += 2 {
		r.Header.Add(kv[i], kv[i+1])
	}
	w := httptest.NewRecorder()
	(&Server{}).version(w, r)
	var out struct {
		WebBuild string `json:"web_build"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("/api/version body %q: %v", w.Body.String(), err)
	}
	return out.WebBuild
}

var localePageMetaRe = regexp.MustCompile(`<meta name="pojun-build" content="([0-9a-f]{16})">`)

// pageBuildIDs returns the build id of the document served for / and of
// /_pojun_build.txt under the same request headers.
func pageBuildIDs(t *testing.T, h http.Handler, kv ...string) (meta, file string) {
	t.Helper()
	m := localePageMetaRe.FindStringSubmatch(localeReq(h, http.MethodGet, "/", kv...).Body.String())
	if m == nil {
		t.Fatalf("document for %v has no pojun-build meta", kv)
	}
	return m[1], strings.TrimSpace(localeReq(h, http.MethodGet, "/_pojun_build.txt", kv...).Body.String())
}

// The frontend (main-content.tsx) marks the shell stale when /api/version's
// web_build differs from the page's <meta name="pojun-build">, and polls
// /_pojun_build.txt for the same value. So for any one request's headers, all
// three must agree, in locale mode and in legacy mode.
func TestLocaleHandlerWebBuildMatchesPage(t *testing.T) {
	t.Cleanup(func() { webuiLocaleActive.Store(nil) })
	fx := localeFixture(allWebuiLocales...)
	h := newWebuiLocaleHandler(fx)
	cases := []struct {
		name string
		kv   []string
		want string // locale the request resolves to
	}{
		{"cookie zh", []string{"Cookie", "pojun_lang=zh"}, "zh"},
		{"cookie en", []string{"Cookie", "pojun_lang=en"}, "en"},
		{"cookie ja", []string{"Cookie", "pojun_lang=ja"}, "ja"},
		{"cookie ko", []string{"Cookie", "pojun_lang=ko"}, "ko"},
		{"cookie beats Accept-Language", []string{"Cookie", "pojun_lang=ja", "Accept-Language", "ko"}, "ja"},
		{"Accept-Language ko", []string{"Accept-Language", "ko-KR,ko;q=0.9,en;q=0.5"}, "ko"},
		{"Accept-Language zh", []string{"Accept-Language", "zh-TW"}, "zh"},
		{"Accept-Language q order", []string{"Accept-Language", "en;q=0.4, ja;q=0.5"}, "ja"},
		{"invalid cookie falls to Accept-Language", []string{"Cookie", "pojun_lang=xx", "Accept-Language", "ja"}, "ja"},
		{"no signals", nil, "en"},
	}
	for _, c := range cases {
		wantID := expectedLocaleBuild(fx, c.want)
		meta, file := pageBuildIDs(t, h, c.kv...)
		api := versionWebBuild(t, c.kv...)
		if meta != wantID || file != wantID || api != wantID {
			t.Errorf("%s: meta=%s file=%s web_build=%s, all three must be the %s digest %s", c.name, meta, file, api, c.want, wantID)
		}
		if api == BuildWeb {
			t.Errorf("%s: web_build equals the deployment digest %s; it must be the request's locale digest", c.name, BuildWeb)
		}
	}

	// Legacy layout: one build, web_build == BuildWeb == the page's meta.
	h = newWebuiLocaleHandler(testWebuiFS())
	for _, kv := range [][]string{nil, {"Cookie", "pojun_lang=ja", "Accept-Language", "ko"}} {
		meta, file := pageBuildIDs(t, h, kv...)
		api := versionWebBuild(t, kv...)
		if BuildWeb == "" || api != BuildWeb || meta != BuildWeb || file != BuildWeb {
			t.Errorf("legacy %v: meta=%s file=%s web_build=%s BuildWeb=%s, want all equal and non-empty", kv, meta, file, api, BuildWeb)
		}
	}
}

// webBuildFor follows the most recently constructed handler: the dev stub
// builds a new one on every webuiHandler() call, and a legacy handler must not
// keep answering with an earlier locale handler's digests.
func TestLocaleHandlerWebBuildForFollowsLastHandler(t *testing.T) {
	t.Cleanup(func() { webuiLocaleActive.Store(nil) })
	fx := localeFixture(allWebuiLocales...)
	ja := []string{"Cookie", "pojun_lang=ja"}

	newWebuiLocaleHandler(fx)
	if got, want := versionWebBuild(t, ja...), expectedLocaleBuild(fx, "ja"); got != want {
		t.Fatalf("locale handler: web_build = %q, want %q", got, want)
	}

	// A legacy handler built afterwards clears the pointer.
	newWebuiLocaleHandler(testWebuiFS())
	if webuiLocaleActive.Load() != nil {
		t.Error("legacy construction left the previous locale handler active")
	}
	if got := versionWebBuild(t, ja...); got == "" || got != BuildWeb {
		t.Errorf("after legacy: web_build = %q, want BuildWeb %q", got, BuildWeb)
	}

	// And a locale handler after that takes over again, with only its locales.
	partial := localeFixture("en", "ko")
	newWebuiLocaleHandler(partial)
	if got, want := versionWebBuild(t, "Cookie", "pojun_lang=ja"), expectedLocaleBuild(partial, "en"); got != want {
		t.Errorf("partial handler, absent locale cookie: web_build = %q, want the en digest %q", got, want)
	}
}

// A locale directory needs both index.html (a regular file) and _next (a
// directory). A legacy export whose route /en/ was exported has en/index.html
// but never en/_next, and must stay on the legacy handler.
func TestLegacyLayoutExportedRouteNamedLikeLocale(t *testing.T) {
	t.Cleanup(func() { webuiLocaleActive.Store(nil) })
	page := func(body string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(`<!DOCTYPE html><html><head><title>t</title></head><body>` + body + `</body></html>`)}
	}
	base := func() fstest.MapFS {
		fx := testWebuiFS()
		fx["en/index.html"] = page("ROUTE-EN")
		return fx
	}
	ck := []string{"Cookie", "pojun_lang=en", "Accept-Language", "en"}

	// Exported route, no en/_next: legacy.
	fx := base()
	legacy := newWebuiHandler(fx)
	h := newWebuiLocaleHandler(fx)
	if BuildWeb != legacy.build {
		t.Errorf("BuildWeb = %q, want the legacy identity %q", BuildWeb, legacy.build)
	}
	if w := localeReq(h, http.MethodGet, "/", ck...); !strings.Contains(w.Body.String(), ">root<") {
		t.Errorf("/ = %q, want the legacy root document", w.Body.String())
	}
	w := localeReq(h, http.MethodGet, "/en/", ck...)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "ROUTE-EN") {
		t.Errorf("/en/ = %d %q, want the exported route", w.Code, w.Body.String())
	}
	if got := wireHeader(w).Values("Vary"); !slices.Equal(got, []string{"Accept"}) {
		t.Errorf("/en/ Vary = %q, want exactly [Accept] in legacy mode", got)
	}
	if webuiLocaleActive.Load() != nil {
		t.Error("legacy layout left a locale handler active")
	}

	// en/_next as a regular file is not a directory: still legacy.
	fx = base()
	fx["en/_next"] = &fstest.MapFile{Data: []byte("not a dir")}
	h = newWebuiLocaleHandler(fx)
	if w := localeReq(h, http.MethodGet, "/", ck...); !strings.Contains(w.Body.String(), ">root<") {
		t.Errorf("en/_next as a file: / = %q, want the legacy root document", w.Body.String())
	}

	// With a real en/_next/ tree it is a locale dist and en/index.html is the home page.
	fx = base()
	fx["en/_next/static/x.js"] = &fstest.MapFile{Data: []byte("x")}
	h = newWebuiLocaleHandler(fx)
	w = localeReq(h, http.MethodGet, "/", ck...)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "ROUTE-EN") {
		t.Errorf("with en/_next: / = %d %q, want en/index.html", w.Code, w.Body.String())
	}
	if got := varyTokens(wireHeader(w)); !slices.Equal(got, []string{"Accept", "Accept-Language", "Cookie"}) {
		t.Errorf("with en/_next: Vary tokens = %v, want the locale set", got)
	}
	if want := expectedCombinedBuild(fx); BuildWeb != want {
		t.Errorf("with en/_next: BuildWeb = %q, want %q", BuildWeb, want)
	}

	// A locale that has index.html but no _next is not routable next to a full one.
	fx = localeFixture("en", "ko")
	fx["ja/index.html"] = page("DOC-ja-no-next")
	h = newWebuiLocaleHandler(fx)
	if got := docLocale(t, localeReq(h, http.MethodGet, "/", "Cookie", "pojun_lang=ja")); got != "en" {
		t.Errorf("ja without _next served %s, want en", got)
	}
}
