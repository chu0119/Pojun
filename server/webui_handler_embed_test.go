//go:build embedui

package server

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

// 用真实的静态导出产物（server/webui/dist）冒烟：MapFS 能证明语义，但证明不了
// 真实产物的命名空间形状（`__next.*.txt`、`_next/static/` 下的哈希文件名、
// 每个路由目录的 index.html）。
//
// 两种布局都要覆盖：上游 `build:static` 的单份导出（扁平），以及多语言构建的
// dist/<locale>/（docs/webui-serving-contract.md §7）。布局判定不在这里重写：
// 走生产入口 newWebuiLocaleHandler，按它返回的类型分支。
func TestWebuiEmbeddedDistSmoke(t *testing.T) {
	root, err := fs.Sub(webuiDist, "webui/dist")
	if err != nil {
		t.Fatal(err)
	}
	switch h := newWebuiLocaleHandler(root).(type) {
	case *webuiHandler:
		smokeFlatDist(t, root, h)
	case *webuiLocaleHandler:
		smokeLocaleDist(t, h)
	default:
		t.Fatalf("newWebuiLocaleHandler 返回了未知类型 %T", h)
	}
}

var smokeBuildRe = regexp.MustCompile(`<meta name="pojun-build" content="([0-9a-f]{16})">`)

// firstChunk 返回 root 下 _next/static 里的第一个真实 .js 文件。
func firstChunk(t *testing.T, root fs.FS) string {
	t.Helper()
	var realChunk string
	if err := fs.WalkDir(root, "_next/static", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || realChunk != "" {
			return nil
		}
		if strings.HasSuffix(p, ".js") {
			realChunk = p
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if realChunk == "" {
		t.Fatal("内嵌产物里没有 _next/static/*.js，dist 可能没拷进去")
	}
	return realChunk
}

func smokeFlatDist(t *testing.T, root fs.FS, h *webuiHandler) {
	realChunk := firstChunk(t, root)

	for _, target := range []string{"/", "/login/", "/system/agents/chain/"} {
		w := serveReq(h, http.MethodGet, target, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s = %d", target, w.Code)
		}
		m := smokeBuildRe.FindStringSubmatch(w.Body.String())
		if m == nil {
			t.Fatalf("GET %s 缺少 pojun-build meta", target)
		}
		if m[1] != h.build || BuildWeb != h.build {
			t.Fatalf("GET %s 身份不一致：meta=%s handler=%s BuildWeb=%s", target, m[1], h.build, BuildWeb)
		}
	}

	w := serveReq(h, http.MethodGet, "/"+realChunk, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /%s = %d", realChunk, w.Code)
	}
	if !strings.Contains(w.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("真实 chunk 不是 immutable：%q", w.Header().Get("Cache-Control"))
	}
	if !strings.HasPrefix(w.Header().Get("Content-Type"), "text/javascript") {
		t.Errorf("真实 chunk Content-Type = %q", w.Header().Get("Content-Type"))
	}

	// 换装后旧标签页最可能请求的那种 URL：同目录、已不存在的哈希文件名。
	gone := "/" + strings.TrimSuffix(realChunk, ".js") + "-gone.js"
	w = serveReq(h, http.MethodGet, gone, nil)
	if w.Code != http.StatusNotFound {
		t.Errorf("GET %s = %d, 缺失 chunk 必须 404", gone, w.Code)
	}
	if strings.Contains(w.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("缺失 chunk 带了 immutable：%q", w.Header().Get("Cache-Control"))
	}

	// Next 16 的 RSC 载荷是实体文件，必须按 text/plain 精确命中。
	w = serveReq(h, http.MethodGet, "/system/agents/chain/index.txt", nil)
	if w.Code != http.StatusOK {
		t.Errorf("RSC 载荷 = %d", w.Code)
	}
	if !strings.HasPrefix(w.Header().Get("Content-Type"), "text/plain") {
		t.Errorf("RSC Content-Type = %q", w.Header().Get("Content-Type"))
	}

	w = serveReq(h, http.MethodGet, "/no-such-route/", nil)
	if w.Code != http.StatusNotFound {
		t.Errorf("未知文档 = %d, 应为 404", w.Code)
	}
	if !strings.Contains(w.Body.String(), `name="pojun-build"`) {
		t.Error("404 页缺少 pojun-build meta")
	}

	w = serveReq(h, http.MethodGet, "/_pojun_build.txt", nil)
	if got := strings.TrimSpace(w.Body.String()); got != h.build {
		t.Errorf("_pojun_build.txt = %q, want %q", got, h.build)
	}
}

// smokeLocaleDist：发布产物必须四种语言齐全；每种语言用 pojun_lang cookie 选中，
// 校验它自己的页面、构建身份、chunk 缓存与 Vary。
func smokeLocaleDist(t *testing.T, h *webuiLocaleHandler) {
	for _, loc := range webuiLocales {
		e := h.find(loc)
		if e == nil {
			t.Fatalf("多语言 dist 缺少 %s（发布产物必须含 zh、en、ja、ko）", loc)
		}
		t.Run(loc, func(t *testing.T) {
			cookie := map[string]string{"Cookie": webuiLangCookie + "=" + loc}

			w := serveReq(h, http.MethodGet, "/", cookie)
			if w.Code != http.StatusOK {
				t.Fatalf("GET / = %d", w.Code)
			}
			body := w.Body.String()
			if !strings.Contains(body, `<html lang="`+loc+`"`) {
				t.Errorf("GET / 没有 <html lang=%q>", loc)
			}
			m := smokeBuildRe.FindStringSubmatch(body)
			if m == nil {
				t.Fatal("GET / 缺少 pojun-build meta")
			}
			r := httptest.NewRequest(http.MethodGet, "/api/version", nil)
			r.Header.Set("Cookie", cookie["Cookie"])
			if want := webBuildFor(r); m[1] != want || m[1] != e.h.build {
				t.Errorf("身份不一致：meta=%s webBuildFor=%s %s 的 handler=%s", m[1], want, loc, e.h.build)
			}
			vary := w.Header().Get("Vary")
			if !strings.Contains(vary, "Cookie") || !strings.Contains(vary, "Accept-Language") {
				t.Errorf("文档 Vary = %q，应含 Cookie 与 Accept-Language", vary)
			}

			w = serveReq(h, http.MethodGet, "/_pojun_build.txt", cookie)
			if got := strings.TrimSpace(w.Body.String()); got != e.h.build {
				t.Errorf("_pojun_build.txt = %q, want %q", got, e.h.build)
			}

			chunk := firstChunk(t, e.root)
			w = serveReq(h, http.MethodGet, "/"+chunk, cookie)
			if w.Code != http.StatusOK {
				t.Fatalf("GET /%s = %d", chunk, w.Code)
			}
			if !strings.Contains(w.Header().Get("Cache-Control"), "immutable") {
				t.Errorf("真实 chunk 不是 immutable：%q", w.Header().Get("Cache-Control"))
			}
			if !strings.HasPrefix(w.Header().Get("Content-Type"), "text/javascript") {
				t.Errorf("真实 chunk Content-Type = %q", w.Header().Get("Content-Type"))
			}
			if v := w.Header().Values("Vary"); len(v) != 0 {
				t.Errorf("_next/static chunk 不应带 Vary：%q", v)
			}

			gone := "/" + strings.TrimSuffix(chunk, ".js") + "-gone.js"
			w = serveReq(h, http.MethodGet, gone, cookie)
			if w.Code != http.StatusNotFound {
				t.Errorf("GET %s = %d, 缺失 chunk 必须 404", gone, w.Code)
			}
			if strings.Contains(w.Header().Get("Cache-Control"), "immutable") {
				t.Errorf("缺失 chunk 带了 immutable：%q", w.Header().Get("Cache-Control"))
			}
		})
	}
}
