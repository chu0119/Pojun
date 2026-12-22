package server

import (
	"encoding/json"
	"log"
	"net/http"
)

// decodeOptionalBody 解析「可选 body」：空 body / EOF 视为零值（finish 可不带 reason）。
// 真正的非法 JSON 仍然报 400。
func decodeOptionalBody(w http.ResponseWriter, r *http.Request, v any) bool {
	if r.Body == nil {
		return true
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		if err.Error() == "EOF" {
			return true
		}
		writeErr(w, 400, "invalid JSON: "+err.Error())
		return false
	}
	return true
}

// finishTaskManual 让运营者显式结束任务（含自主推进且目标被外部条件永久阻塞的情况）。
// 目标未达成时按既有口径落 timeout（界面显示「未完成·已停止」），不伪造 goal met。
// （内部版 v0.12.66 取长：人工结束任务收口，修复 autopilot 目标未达无限循环。）
func (s *Server) finishTaskManual(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	t, ok := s.m.Task(id)
	if !ok || t == nil {
		writeErr(w, 404, "task not found")
		return
	}
	if isTerminalStatus(t.lifecycleSnapshot().Status) {
		writeErr(w, 409, "任务已是终态，无需结束")
		return
	}
	var req struct {
		Reason string `json:"reason"`
	}
	if !decodeOptionalBody(w, r, &req) {
		return
	}
	if err := s.engine.ManualFinishTask(t.ID, req.Reason); err != nil {
		writeErr(w, 409, err.Error())
		return
	}
	log.Printf("[task %s] 人工结束任务（manual_finish）", t.ID)
	writeJSON(w, 202, map[string]any{"ok": true, "status": "settling"})
}
