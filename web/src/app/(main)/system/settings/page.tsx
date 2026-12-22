"use client";

import * as React from "react";

import {
  CpuIcon,
  DatabaseIcon,
  FlaskConicalIcon,
  GaugeIcon,
  KeyboardIcon,
  RadioTowerIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TimerResetIcon,
  WalletIcon,
} from "lucide-react";
import { toast } from "sonner";

import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { withBase } from "@/lib/base-path";
import { CHAT_SEND_MODE_OPTIONS, type ChatSendMode, setChatSendMode, useChatSendMode } from "@/lib/chat-send-mode";
import { useT } from "@/lib/i18n/i18n-provider";
import { tfNow } from "@/lib/i18n/now";
import type { Settings } from "@/lib/types";

import { HostAllowlistCard } from "./_components/host-allowlist-card";
import { LanguageCard } from "./_components/language-card";
import { MFACard } from "./_components/mfa-card";
import { PathPrefixCard } from "./_components/path-prefix-card";
import { PeakValleyCard } from "./_components/peak-valley-card";
import { ResourceCard } from "./_components/resource-card";
import { TLSCard } from "./_components/tls-card";
import { UpdateCard } from "./_components/update-card";

const SETTING_SECTIONS = [
  { id: "version", title: "settings.section.version" },
  { id: "uilang", title: "settings.section.uilang" },
  { id: "network", title: "settings.section.network" },
  { id: "security", title: "settings.section.security" },
  { id: "runtime", title: "settings.section.runtime" },
  { id: "model", title: "settings.section.model" },
  { id: "prefs", title: "settings.section.prefs" },
  { id: "maintenance", title: "settings.section.maintenance" },
];

export default function SystemSettingsPage() {
  const { t, tf } = useT();
  // A2 分区化：默认只显示日常设置项；开关打开后追加高级卡（约束注入/预算/压缩/实验等）。
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  // scope_auto_approve（Agent 自主审批）：off/covered/all，默认 all（与内部版一致）。
  const [scopeAutoApprove, setScopeAutoApprove] = React.useState("all");
  const [trafficCapture, setTrafficCapture] = React.useState(false);
  const [trafficMode, setTrafficMode] = React.useState<"off" | "evidence" | "full">("off");
  const [retentionCfg, setRetentionCfg] = React.useState({
    evidenceHours: 24,
    evidenceMaxGB: 2,
    llmKeepDays: 0,
    llmMaxRows: 0,
  });
  const [savingRetention, setSavingRetention] = React.useState(false);
  const [agentTrafficBinding, setAgentTrafficBinding] = React.useState(false);
  const [webSearch, setWebSearch] = React.useState(false);
  const [backend, setBackend] = React.useState("ddgs");
  // DeepSeek 独立搜索凭据（v0.12.47 下放）：base_url 明文回显，key 只回显是否已设。
  const [dsBaseUrl, setDsBaseUrl] = React.useState("");
  const [dsKeyInput, setDsKeyInput] = React.useState("");
  const [dsKeySet, setDsKeySet] = React.useState(false);
  const [braveKeySet, setBraveKeySet] = React.useState(false);
  const [braveKeyInput, setBraveKeyInput] = React.useState("");
  const [tavilyKeySet, setTavilyKeySet] = React.useState(false);
  const [tavilyKeyInput, setTavilyKeyInput] = React.useState("");
  const [savingTavilyKey, setSavingTavilyKey] = React.useState(false);
  const [proxyInput, setProxyInput] = React.useState("");
  const [savingProxy, setSavingProxy] = React.useState(false);
  const [globalProxyInput, setGlobalProxyInput] = React.useState("");
  const [savedGlobalProxy, setSavedGlobalProxy] = React.useState(""); // #33：状态提示跟已保存值，不跟草稿
  const [artMaxCount, setArtMaxCount] = React.useState("");
  const [artMaxBytes, setArtMaxBytes] = React.useState("");
  const [savingArtifactQuota, setSavingArtifactQuota] = React.useState(false);
  const [savingGlobalProxy, setSavingGlobalProxy] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  // 诊断包导出
  const [diagDetail, setDiagDetail] = React.useState(false);
  const [exportingDiag, setExportingDiag] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [savingKey, setSavingKey] = React.useState(false);
  const [pyInterp, setPyInterp] = React.useState("");
  const [workers, setWorkers] = React.useState("3");
  const [savingWorkers, setSavingWorkers] = React.useState(false);
  // 任务自动收尾（v0.5.0）。
  const [autoFinishEnabled, setAutoFinishEnabled] = React.useState(true);
  const [autoFinishIdle, setAutoFinishIdle] = React.useState("3");
  const [autoFinishMin, setAutoFinishMin] = React.useState("5");
  const [autoFinishCoverage, setAutoFinishCoverage] = React.useState("0");
  const [autoFinishMax, setAutoFinishMax] = React.useState("80");
  const [autopilotDefault, setAutopilotDefault] = React.useState(true);
  const [autopilotStall, setAutopilotStall] = React.useState("8");
  const [autopilotMaxExt, setAutopilotMaxExt] = React.useState("10");
  const [autopilotWaves, setAutopilotWaves] = React.useState("2");
  const [intentQueueLimit, setIntentQueueLimit] = React.useState("8");
  const [intentRequiresGate, setIntentRequiresGate] = React.useState(false);
  const [intentBudgetEnabled, setIntentBudgetEnabled] = React.useState(true);
  const [intentBudgetTokens, setIntentBudgetTokens] = React.useState("3000000");
  const [intentBudgetMinutes, setIntentBudgetMinutes] = React.useState("0");
  const [intentBudgetMode, setIntentBudgetMode] = React.useState("soft");
  const [savingIntentBudget, setSavingIntentBudget] = React.useState(false);
  // 任务级预算（v0.4.101）：0=不限；达到 warn_pct 提醒，100% 收尾。
  const [taskBudgetTokens, setTaskBudgetTokens] = React.useState("0");
  const [taskBudgetUSD, setTaskBudgetUSD] = React.useState("0");
  const [taskBudgetMinutes, setTaskBudgetMinutes] = React.useState("0");
  const [taskBudgetWarnPct, setTaskBudgetWarnPct] = React.useState("80");
  const [savingTaskBudget, setSavingTaskBudget] = React.useState(false);
  const [savingAutoFinish, setSavingAutoFinish] = React.useState(false);
  // 冷节点压缩的输出预算与墙钟上限。0=用默认值(65536 token / 20 分钟)。
  const [compactionTokens, setCompactionTokens] = React.useState("0");
  const [compactionTimeout, setCompactionTimeout] = React.useState("0");
  const [compactionMembers, setCompactionMembers] = React.useState("0");
  const [savingCompaction, setSavingCompaction] = React.useState(false);
  // B10:压缩器钉住的 LLM 配置。"0"=跟随规划器(历史行为)。选项来自 LLM 配置列表,
  // 加载失败时不挡页面,只显示「跟随规划器」一项。
  const [compactorProfile, setCompactorProfile] = React.useState("0");
  const [llmProfileOpts, setLlmProfileOpts] = React.useState<{ id: string; name: string }[]>([]);
  // 操作约束注入范围(默认都开)。
  const [injectPlanner, setInjectPlanner] = React.useState(true);
  const [injectWorker, setInjectWorker] = React.useState(true);
  // 实验功能:noa 上下文压缩(默认关)。
  const [noaCompaction, setNoaCompaction] = React.useState(false);
  // 纯前端偏好：不走 /api/settings，直接读写 localStorage。
  const sendMode = useChatSendMode();

  const apply = React.useCallback((s: Settings) => {
    setTrafficCapture(!!s.traffic_capture);
    setTrafficMode(s.traffic_mode ?? (s.traffic_capture ? "full" : "off"));
    setRetentionCfg({
      evidenceHours: s.traffic_evidence_window_hours ?? 24,
      evidenceMaxGB: s.traffic_evidence_max_gb ?? 2,
      llmKeepDays: s.storage_llm_keep_days ?? 0,
      llmMaxRows: s.storage_llm_max_rows ?? 0,
    });
    setAgentTrafficBinding(!!s.agent_traffic_binding);
    setWebSearch(!!s.web_search_enabled);
    setBackend(s.web_search_backend || "ddgs");
    setBraveKeySet(!!s.brave_key_set);
    setTavilyKeySet(!!s.tavily_key_set);
    setDsBaseUrl(s.web_search_base_url ?? "");
    setScopeAutoApprove(s.scope_auto_approve || "all");
    setDsKeySet(!!s.web_search_api_key_set);
    setProxyInput(s.web_search_proxy ?? "");
    setGlobalProxyInput(s.global_proxy ?? "");
    setSavedGlobalProxy(s.global_proxy ?? "");
    setArtMaxCount(String(s.artifact_max_count ?? ""));
    setArtMaxBytes(String(Math.round((s.artifact_max_bytes ?? 0) / (1024 * 1024)) || ""));
    setPyInterp(s.python_interpreter ?? "");
    setWorkers(String(s.workers ?? 3));
    setCompactionTokens(String(s.compaction_max_tokens ?? 0));
    setCompactionTimeout(String(s.compaction_timeout_seconds ?? 0));
    setCompactionMembers(String(s.compaction_max_members ?? 0));
    setCompactorProfile(String(s.compactor_profile_id ?? 0));
    setInjectPlanner(s.constraints_inject_planner !== false);
    setInjectWorker(s.constraints_inject_worker !== false);
    setNoaCompaction(!!s.noa_compaction);
    setAutoFinishEnabled(s.auto_finish_enabled !== false);
    setAutoFinishIdle(String(s.auto_finish_idle_rounds ?? 3));
    setAutoFinishMin(String(s.auto_finish_min_rounds ?? 5));
    setAutoFinishCoverage(String(s.auto_finish_coverage_pct ?? 0));
    setAutoFinishMax(String(s.auto_finish_max_rounds ?? 80));
    setAutopilotDefault(s.autopilot_default !== false);
    setAutopilotStall(String(s.autopilot_stall_minutes ?? 8));
    setAutopilotMaxExt(String(s.autopilot_max_extensions ?? 10));
    setAutopilotWaves(String(s.autopilot_extend_waves ?? 2));
    setIntentQueueLimit(String(s.intent_queue_limit ?? 8));
    setIntentRequiresGate(!!s.intent_requires_gate);
    setIntentBudgetEnabled(s.intent_budget_enabled !== false);
    setIntentBudgetTokens(String(s.intent_budget_tokens ?? 3000000));
    setIntentBudgetMinutes(String(s.intent_budget_minutes ?? 0));
    setIntentBudgetMode(s.intent_budget_mode === "hard" ? "hard" : "soft");
    setTaskBudgetTokens(String(s.task_budget_tokens ?? 0));
    setTaskBudgetUSD(String(s.task_budget_usd ?? 0));
    setTaskBudgetMinutes(String(s.task_budget_minutes ?? 0));
    setTaskBudgetWarnPct(String(s.task_budget_warn_pct ?? 80));
  }, []);

  const saveWorkers = () => {
    const n = Number(workers);
    if (!Number.isInteger(n) || n <= 0) {
      toast.error(tfNow("settings.i170", "并发数必须是大于 0 的整数"));
      return;
    }
    setSavingWorkers(true);
    api
      .setSettings({ workers: n })
      .then((s) => {
        apply(s);
        toast.success(tfNow("settings.i171", "已保存并发工作 agent 数（对之后启动的任务生效）"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingWorkers(false));
  };

  const saveAutoFinish = () => {
    const idle = Number(autoFinishIdle);
    const min = Number(autoFinishMin);
    const cov = Number(autoFinishCoverage);
    const max = Number(autoFinishMax);
    if (!Number.isInteger(idle) || idle < 2 || idle > 20) {
      toast.error(tfNow("settings.i172", "连续无新增轮数必须在 2–20 之间"));
      return;
    }
    if (!Number.isInteger(min) || min < 1 || min > 50) {
      toast.error(tfNow("settings.i173", "最少规划轮数必须在 1–50 之间"));
      return;
    }
    if (!Number.isInteger(cov) || cov < 0 || cov > 100) {
      toast.error(tfNow("settings.i174", "覆盖率阈值必须在 0–100 之间（0 = 关闭）"));
      return;
    }
    if (!Number.isInteger(max) || max < 0 || max > 500) {
      toast.error(tfNow("settings.i175", "最大规划轮数必须在 0–500 之间（0 = 不限）"));
      return;
    }
    // 自主推进 + 派发节流同卡校验（v0.4.68 下放参数的后端区间）
    const stall = Number(autopilotStall);
    const maxExt = Number(autopilotMaxExt);
    const waves = Number(autopilotWaves);
    const queueLimit = Number(intentQueueLimit);
    if (!Number.isInteger(stall) || stall < 3 || stall > 120) {
      toast.error("停滞判定窗口必须在 3–120 分钟之间");
      return;
    }
    if (!Number.isInteger(maxExt) || maxExt < 0 || maxExt > 10) {
      toast.error("deadline 延长上限必须在 0–10 之间");
      return;
    }
    if (!Number.isInteger(waves) || waves < 0 || waves > 10) {
      toast.error("续杯波次必须在 0–10 之间");
      return;
    }
    if (!Number.isInteger(queueLimit) || queueLimit < 0 || queueLimit > 200) {
      toast.error("意图队列上限必须在 0–200 之间（0 = 关闭节流）");
      return;
    }
    setSavingAutoFinish(true);
    api
      .setSettings({
        auto_finish_enabled: autoFinishEnabled,
        auto_finish_idle_rounds: idle,
        auto_finish_min_rounds: min,
        auto_finish_coverage_pct: cov,
        auto_finish_max_rounds: max,
        autopilot_default: autopilotDefault,
        autopilot_stall_minutes: stall,
        autopilot_max_extensions: maxExt,
        autopilot_extend_waves: waves,
        intent_queue_limit: queueLimit,
        intent_requires_gate: intentRequiresGate,
      })
      .then((s) => {
        apply(s);
		toast.success(tfNow("settings.autopilotSaveOk", "已保存自动收尾 / 自主推进设置（下一轮规划生效）"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingAutoFinish(false));
  };

  const saveIntentBudget = () => {
    const tokens = Number(intentBudgetTokens);
    if (!Number.isInteger(tokens) || tokens < 500000 || tokens > 20000000) {
      toast.error(tfNow("settings.i177", "意图 token 预算必须在 500000–20000000 之间"));
      return;
    }
    const mins = Number(intentBudgetMinutes);
    if (!Number.isInteger(mins) || mins < 0 || mins > 240) {
      toast.error(tfNow("settings.i178", "墙钟预算必须在 0–240 分钟（0=关）"));
      return;
    }
    if (intentBudgetMode !== "soft" && intentBudgetMode !== "hard") {
      toast.error(tfNow("settings.i179", "预算模式仅支持 soft / hard"));
      return;
    }
    setSavingIntentBudget(true);
    api
      .setSettings({
        intent_budget_enabled: intentBudgetEnabled,
        intent_budget_tokens: tokens,
        intent_budget_minutes: mins,
        intent_budget_mode: intentBudgetMode,
      })
      .then((s) => {
        apply(s);
        toast.success(tfNow("settings.i180", "已保存意图预算（对之后启动的意图生效）"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingIntentBudget(false));
  };

  const saveTaskBudget = () => {
    const tokens = Number(taskBudgetTokens);
    if (!Number.isInteger(tokens) || (tokens !== 0 && (tokens < 100000 || tokens > 2000000000))) {
      toast.error(tfNow("settings.i181", "任务 token 预算必须为 0（不限）或 100000–2000000000"));
      return;
    }
    const usd = Number(taskBudgetUSD);
    if (!Number.isFinite(usd) || usd < 0 || usd > 1000000) {
      toast.error(tfNow("settings.i182", "任务 USD 预算必须在 0–1000000（0=不限）"));
      return;
    }
    const mins = Number(taskBudgetMinutes);
    if (!Number.isInteger(mins) || mins < 0 || mins > 10080) {
      toast.error(tfNow("settings.i183", "任务墙钟预算必须在 0–10080 分钟（0=不限）"));
      return;
    }
    const warn = Number(taskBudgetWarnPct);
    if (!Number.isInteger(warn) || warn < 50 || warn > 95) {
      toast.error(tfNow("settings.i184", "预警阈值必须在 50–95（%）"));
      return;
    }
    setSavingTaskBudget(true);
    api
      .setSettings({
        task_budget_tokens: tokens,
        task_budget_usd: usd,
        task_budget_minutes: mins,
        task_budget_warn_pct: warn,
      })
      .then((s) => {
        apply(s);
        toast.success(tfNow("settings.i185", "已保存任务级预算（每一轮规划前检查）"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingTaskBudget(false));
  };

  const saveCompaction = () => {
    const t = Number(compactionTokens);
    const to = Number(compactionTimeout);
    const m = Number(compactionMembers);
    if (!Number.isInteger(t) || t < 0) {
      toast.error(tfNow("settings.i186", "输出预算必须是不小于 0 的整数（0 = 默认）"));
      return;
    }
    if (!Number.isInteger(to) || to < 0) {
      toast.error(tfNow("settings.i187", "超时必须是不小于 0 的整数秒（0 = 默认）"));
      return;
    }
    if (!Number.isInteger(m) || m < 0) {
      toast.error(tfNow("settings.i188", "单块节点数必须是不小于 0 的整数（0 = 默认）"));
      return;
    }
    setSavingCompaction(true);
    api
      .setSettings({
        compaction_max_tokens: t,
        compaction_timeout_seconds: to,
        compaction_max_members: m,
      })
      .then((s) => {
        apply(s);
        toast.success(tfNow("settings.i189", "已保存压缩参数（对之后启动的任务生效）"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingCompaction(false));
  };

  const savePython = () => {
    setSaving(true);
    api
      .setSettings({ python_interpreter: pyInterp.trim() })
      .then((s) => {
        apply(s);
        toast.success(tfNow("settings.i190", "已保存 Python 解释器配置"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSaving(false));
  };
  const detectPython = () => {
    setSaving(true);
    api
      .detectPython()
      .then((r) => setPyInterp(r.python_interpreter))
      .catch(() => undefined)
      .finally(() => setSaving(false));
  };

  React.useEffect(() => {
    api
      .settings()
      .then(apply)
      .catch(() => undefined)
      .finally(() => setLoaded(true));
    // B10:压缩器模型下拉需要配置列表。best-effort——失败只是少几个选项。
    api
      .llmProfiles()
      .then((ps) => setLlmProfileOpts(ps.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => setLlmProfileOpts([]));
  }, [apply]);

  const changeTrafficMode = (mode: "off" | "evidence" | "full") => {
    const prev = trafficMode;
    setTrafficMode(mode); // optimistic
    setTrafficCapture(mode !== "off");
    setSaving(true);
    api
      .setSettings({ traffic_mode: mode })
      .then(apply)
      .catch(() => {
        setTrafficMode(prev);
        setTrafficCapture(prev !== "off");
      })
      .finally(() => setSaving(false));
  };

  const saveRetention = () => {
    const c = retentionCfg;
    if (!Number.isInteger(c.evidenceHours) || c.evidenceHours < 0 || c.evidenceHours > 8760) {
      toast.error(tfNow("settings.i191", "证据模式保留窗口必须在 0–8760 小时之间（0=不按时间清理）"));
      return;
    }
    if (!Number.isInteger(c.evidenceMaxGB) || c.evidenceMaxGB < 0 || c.evidenceMaxGB > 4096) {
      toast.error(tfNow("settings.i192", "证据模式容量上限必须在 0–4096 GB 之间（0=不限）"));
      return;
    }
    if (!Number.isInteger(c.llmKeepDays) || c.llmKeepDays < 0 || c.llmKeepDays > 3650) {
      toast.error(tfNow("settings.i193", "LLM 审计保留必须在 0–3650 天之间（0=关闭）"));
      return;
    }
    if (!Number.isInteger(c.llmMaxRows) || c.llmMaxRows < 0 || c.llmMaxRows > 10000000) {
      toast.error(tfNow("settings.i194", "LLM 审计行数上限必须在 0–10000000 之间（0=不限）"));
      return;
    }
    setSavingRetention(true);
    api
      .setSettings({
        traffic_evidence_window_hours: c.evidenceHours,
        traffic_evidence_max_gb: c.evidenceMaxGB,
        storage_llm_keep_days: c.llmKeepDays,
        storage_llm_max_rows: c.llmMaxRows,
      })
      .then((s) => {
        apply(s);
        toast.success(tfNow("settings.i195", "已保存留存策略（由后台巡检执行，不会立即删除）"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingRetention(false));
  };

  const toggleInjectPlanner = (v: boolean) => {
    setInjectPlanner(v); // optimistic
    api
      .setSettings({ constraints_inject_planner: v })
      .then(apply)
      .catch(() => setInjectPlanner(!v)); // revert on failure
  };

  const toggleAgentTrafficBinding = (v: boolean) => {
    setAgentTrafficBinding(v);
    setSaving(true);
    api
      .setSettings({ agent_traffic_binding: v })
      .then((s) => {
        apply(s);
        toast.success(
          v ? tfNow("settings.i196", "已开启 Agent 自动绑定流量") : tfNow("settings.i197", "已关闭 Agent 自动绑定流量"),
        );
      })
      .catch((e) => {
        setAgentTrafficBinding(!v);
        toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message }));
      })
      .finally(() => setSaving(false));
  };

  const toggleInjectWorker = (v: boolean) => {
    setInjectWorker(v); // optimistic
    api
      .setSettings({ constraints_inject_worker: v })
      .then(apply)
      .catch(() => setInjectWorker(!v)); // revert on failure
  };

  const toggleNoaCompaction = (v: boolean) => {
    setNoaCompaction(v); // optimistic
    api
      .setSettings({ noa_compaction: v })
      .then((s) => {
        apply(s);
        toast.success(
          v
            ? tfNow("settings.i198", "已开启 noa 上下文压缩（对之后启动的运行生效）")
            : tfNow("settings.i199", "已关闭 noa 上下文压缩（恢复内置压缩）"),
        );
      })
      .catch((e) => {
        setNoaCompaction(!v); // revert on failure
        toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message }));
      });
  };

  // B10:压缩器钉住的配置，onValueChange 即存（乐观更新）。对之后启动的任务与
  // 运行中任务的下一轮生效——后端会在保存时重建任务 agent 集合。
  const saveCompactorProfile = (v: string) => {
    const prev = compactorProfile;
    setCompactorProfile(v);
    api
      .setSettings({ compactor_profile_id: Number(v) })
      .then((s) => {
        apply(s);
        toast.success(
          Number(v) > 0
            ? tfNow("settings.i200", "已保存压缩器模型（对之后启动的任务生效）")
            : tfNow("settings.i201", "已恢复压缩器跟随规划器"),
        );
      })
      .catch((e) => {
        setCompactorProfile(prev); // revert on failure
        toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message }));
      });
  };

  // Persist a web-search patch (enable and/or backend). Optimistic with refetch.
  const saveWebSearch = (patch: Partial<Settings>) => {
    setSaving(true);
    api
      .setSettings(patch)
      .then((s) => {
        apply(s);
        toast.success(tfNow("settings.i202", "已保存网络搜索配置"));
      })
      .catch((e) => {
        toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message }));
        api
          .settings()
          .then(apply)
          .catch(() => undefined);
      })
      .finally(() => setSaving(false));
  };

  const saveScopeAutoApprove = (v: string) => {
    const prev = scopeAutoApprove;
    setScopeAutoApprove(v);
    api
      .setSettings({ scope_auto_approve: v })
      .then((s) => {
        apply(s);
        toast.success(
          v === "all"
            ? tfNow("settings.i203", "Agent 范围申请将全部自动批准（危险范围校验仍生效）")
            : v === "covered"
              ? tfNow("settings.i204", "命中已批准归属的范围才自动批准")
              : tfNow("settings.i205", "已切换为人工审批：Agent 申请落 pending，任务页逐条批准"),
        );
      })
      .catch((e) => {
        setScopeAutoApprove(prev);
        toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message }));
      });
  };

  // DeepSeek 独立搜索凭据（原生 /v1/tools/search 接口）：与 brave/tavily 同款
  // 「留空不变，填了覆盖」。base_url 做与后端一致的归一预览后再保存。
  const saveDsCreds = () => {
    const patch: Partial<Settings> = { web_search_base_url: dsBaseUrl.trim() };
    if (dsKeyInput.trim() !== "") patch.web_search_api_key = dsKeyInput.trim();
    setSaving(true);
    api
      .setSettings(patch)
      .then((s) => {
        apply(s);
        setDsKeyInput("");
        toast.success(tfNow("settings.i206", "已保存 DeepSeek 搜索凭据"));
      })
      .catch((e) => {
        toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message }));
        api
          .settings()
          .then(apply)
          .catch(() => undefined);
      })
      .finally(() => setSaving(false));
  };

  // 与后端 parseDeepSeekBase 同一规则：裸域名补 https；根地址 / /v1 / 完整端点 / 旧
  // anthropic 地址都归一成最终请求端点展示。
  const dsEndpointPreview = (() => {
    let b = dsBaseUrl.trim();
    if (b === "") return "https://api.deepseek.com/v1/tools/search";
    if (!b.includes("://")) b = "https://" + b;
    b = b.replace(/\/+$/, "");
    if (/\/chat\/completions$|\/messages$/.test(b)) {
      return b.replace(/\/chat\/completions$|\/messages$/, "/tools/search");
    }
    if (/\/v\d+$/.test(b)) return b + "/tools/search";
    if (/\/v\d+\/tools\/search$/.test(b)) return b;
    return b + "/v1/tools/search";
  })();

  const saveBraveKey = () => {
    setSavingKey(true);
    api
      .setSettings({ brave_search_api_key: braveKeyInput })
      .then((s) => {
        apply(s);
        setBraveKeyInput("");
        toast.success(tfNow("settings.i207", "已保存 Brave API Key"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingKey(false));
  };

  const saveTavilyKey = () => {
    setSavingTavilyKey(true);
    api
      .setSettings({ tavily_search_api_key: tavilyKeyInput })
      .then((s) => {
        apply(s);
        setTavilyKeyInput("");
        toast.success(tfNow("settings.i208", "已保存 Tavily API Key"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingTavilyKey(false));
  };

  const saveProxy = () => {
    setSavingProxy(true);
    api
      .setSettings({ web_search_proxy: proxyInput.trim() })
      .then((s) => {
        apply(s);
        toast.success(
          proxyInput.trim()
            ? tfNow("settings.i209", "已保存出口代理")
            : tfNow("settings.i210", "已清除出口代理（改为直连）"),
        );
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingProxy(false));
  };

  const saveGlobalProxy = () => {
    setSavingGlobalProxy(true);
    api
      .setSettings({ global_proxy: globalProxyInput.trim() })
      .then((s) => {
        apply(s);
        toast.success(
          globalProxyInput.trim()
            ? tfNow("settings.i211", "已保存全局代理")
            : tfNow("settings.i212", "已清除全局代理（改为直连）"),
        );
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingGlobalProxy(false));
  };

  // #45/#50：证据附件限额（空值=恢复默认 300 件 / 500MB）。
  const saveArtifactQuota = () => {
    const cnt = parseInt(artMaxCount, 10);
    const mb = parseInt(artMaxBytes, 10);
    setSavingArtifactQuota(true);
    api
      .setSettings({
        artifact_max_count: Number.isFinite(cnt) && cnt > 0 ? cnt : 0,
        artifact_max_bytes: Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0,
      })
      .then((st) => {
        apply(st);
        toast.success(tfNow("settings.i213", "已保存证据附件限额"));
      })
      .catch((e) => toast.error(tfNow("findings.i050", "保存失败：{message}", { message: (e as Error).message })))
      .finally(() => setSavingArtifactQuota(false));
  };

  // Run a real "test" search ("test") against the CURRENT form values (backend +
  // proxy + entered key), falling back to saved values server-side. Toasts result.
  const runTest = () => {
    setTesting(true);
    api
      .testWebSearch({
        web_search_backend: backend,
        web_search_proxy: proxyInput.trim(),
        brave_search_api_key: braveKeyInput,
        tavily_search_api_key: tavilyKeyInput,
        web_search_base_url: dsBaseUrl.trim(),
        web_search_api_key: dsKeyInput.trim(),
      })
      .then((r) => {
        if (r.ok)
          toast.success(
            tfNow("settings.i214", "搜索测试成功 · {backend} 返回 {count} 条结果", {
              backend: r.backend,
              count: r.count,
            }),
          );
        else
          toast.error(
            tfNow("settings.i215", "搜索测试失败：{error}", { error: r.error || tfNow("llm.i263", "未知错误") }),
          );
      })
      .catch((e) => toast.error(tfNow("settings.i216", "搜索测试失败：{message}", { message: (e as Error).message })))
      .finally(() => setTesting(false));
  };

  // brave-free selected but no key stored and none being entered → tool stays off.
  const braveNeedsKey = webSearch && backend === "brave-free" && !braveKeySet;

  async function exportDiagnostics() {
    if (exportingDiag) return;
    setExportingDiag(true);
    try {
      await api.exportDiagnostics({ detail: diagDetail });
      toast.success(tfNow("settings.i217", "诊断包已开始下载"));
    } catch (e) {
      toast.error(tfNow("findings.i031", "导出失败：{message}", { message: (e as Error).message }));
    } finally {
      setExportingDiag(false);
    }
  }

  return (
    <div className="flex flex-1 flex-col gap-4 md:gap-6">
      <PageHeader eyebrow={t("settings.eyebrow")} title={t("settings.title")} description={t("settings.description")} />

      {/* 两列网格 + 分区标题（参考内部版）：卡片按语义分组、同行等高；
          分区标题本身是 col-span-2 的网格项，因此总在新区块行首。 */}
      {/* A2 分区化：吸顶工具行（高级设置开关 + 分区锚点导航）；分区语义对齐内部版，卡片全量保留。 */}
      <div className="sticky top-(--statusbar-h) z-20 -mx-2 flex flex-wrap items-center gap-x-4 gap-y-2 border-b bg-background/95 px-2 py-2 backdrop-blur">
        <div className="flex items-center gap-2">
          <Switch id="show-advanced" checked={showAdvanced} onCheckedChange={setShowAdvanced} />
          <Label htmlFor="show-advanced" className="font-normal text-muted-foreground text-sm">
            {t("settings.showAdvanced")}
          </Label>
        </div>
        <nav className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {SETTING_SECTIONS.map((sec) => (
            <a
              key={sec.id}
              href={`#${sec.id}`}
              className="whitespace-nowrap rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {t(sec.title)}
            </a>
          ))}
        </nav>
      </div>
      <div className="space-y-10">
        <section id="version" className="scroll-mt-24 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("settings.section.version")}
          </h2>
          <div className="grid grid-cols-1 items-stretch gap-4 md:gap-6 lg:grid-cols-2 [&_[data-slot=card]]:h-full [&_[data-slot=card-content]]:flex-1">
            <div className="order-2 lg:col-span-2 [&_[data-slot=card]]:h-full">
              <UpdateCard />
            </div>
          </div>
        </section>
        <section id="uilang" className="scroll-mt-24 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("settings.section.uilang")}
          </h2>
          <div className="grid grid-cols-1 items-stretch gap-4 md:gap-6 lg:grid-cols-2 [&_[data-slot=card]]:h-full [&_[data-slot=card-content]]:flex-1">
            <div className="order-13 lg:col-span-2 [&_[data-slot=card]]:h-full">
              <LanguageCard />
            </div>

          </div>
        </section>
        <section id="network" className="scroll-mt-24 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("settings.section.network")}
          </h2>
          <div className="grid grid-cols-1 items-stretch gap-4 md:gap-6 lg:grid-cols-2 [&_[data-slot=card]]:h-full [&_[data-slot=card-content]]:flex-1">
            <Card className="order-13">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <RadioTowerIcon className="size-4" />
                  {tfNow("dashboard.trafficCapture", "流量捕获")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i339", "三段式：")}<b>{tfNow("settings.i218", "完全关闭")}</b>
                  {tfNow("settings.i219", "（默认）不记录、不注入代理；")}
                  <b>{tfNow("settings.i220", "仅证据相关")}</b>{tfNow("settings.i340", "正常抓取，但只长期保留已绑定到漏洞/证据的流量，其余按短窗口自动清理；")}<b>{tfNow("settings.i221", "全量保存")}</b>{tfNow("settings.i341", "按“系统维护 →流量保留”的天数保存。 切换后即时重建 Agent 生效。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap items-center justify-between gap-4">
                <Label htmlFor="traffic-mode" className="font-normal text-muted-foreground text-sm">
                  {trafficMode === "off"
                    ? tfNow("settings.i222", "已关闭 · 不记录、不注入代理")
                    : trafficMode === "evidence"
                      ? tfNow("settings.i223", "仅证据相关 · 未绑定证据的流量按短窗口清理")
                      : tfNow("settings.i224", "全量保存 · 按保留策略清理")}
                </Label>
                <Select
                  value={trafficMode}
                  onValueChange={(v) => changeTrafficMode(v as "off" | "evidence" | "full")}
                  disabled={!loaded || saving}
                >
                  <SelectTrigger id="traffic-mode" className="w-44">

                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off">{tfNow("settings.i218", "完全关闭")}</SelectItem>
                    <SelectItem value="evidence">{tfNow("settings.i220", "仅证据相关")}</SelectItem>
                    <SelectItem value="full">{tfNow("settings.i221", "全量保存")}</SelectItem>
                  </SelectContent>
                </Select>
              </CardContent>
            </Card>
            <Card className="order-14">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <RadioTowerIcon className="size-4" />
                  {tfNow("settings.i342", "Agent 自动绑定流量")}
                </CardTitle>
                <CardDescription id="agent-traffic-binding-description">
                  {tfNow("settings.i343", "默认关闭。开启后，漏洞入库时触发的报告 Agent 会核对已有 HTTP 请求/响应，关联对应流量后再编写报告。")}
                  <b>{tfNow("settings.i225", "查阅数据包及额外的工具调用会增加 Token 消耗。")}</b>
                  <br />
                  {tfNow("settings.i344", "TCP、未抓包或没有匹配流量时仍可正常上报。此开关不影响流量捕获、人工绑定及已保存证据的查看。 对下一轮Agent 生效；关闭后会立即拒绝新的自动绑定。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex items-center justify-between gap-4">
                <Label htmlFor="agent-traffic-binding" className="font-normal text-muted-foreground text-sm">
                  {agentTrafficBinding
                    ? tfNow("settings.i226", "已开启 · 会增加 Token 消耗")
                    : tfNow("settings.i227", "已关闭 · 可继续人工绑定")}
                </Label>
                <Switch
                  id="agent-traffic-binding"
                  aria-describedby="agent-traffic-binding-description"
                  checked={agentTrafficBinding}
                  disabled={!loaded || saving}
                  onCheckedChange={toggleAgentTrafficBinding}
                />
              </CardContent>
            </Card>
            <Card className="order-15">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <RadioTowerIcon className="size-4" />
                  {tfNow("shell.egress.global", "全局代理")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i345", "所有 Agent 的")}<b>{tfNow("settings.i228", "目标流量")}</b>
                  {tfNow("settings.i229", "经此代理出网（隐藏源 IP / 走跳板）。支持")} <b>http / https / socks5</b>
                  {tfNow("settings.i346", "，可带")} <code>user:pass</code> {tfNow("settings.i347", "认证。留空=直连。")}
                  <br />
                  {tfNow("common.on", "开启")}<b>{tfNow("ov.capture", "流量捕获")}</b>
                  {tfNow("settings.i230", "时，它作为记录代理的")}
                  <b>{tfNow("settings.i231", "上游")}</b>{tfNow("settings.i348", "（流量仍全量落库，再经此代理出网）；关闭捕获时，直接注入 Agent的 bash / WebFetch 出网。与网络搜索代理、LLM 代理相互独立。检查和下载程序更新优先使用宿主环境中的「装机代理」，未配置时才使用全局代理。")}
                  <br />
                  <b>{tfNow("tasks.i035", "提示")}</b>
                  {tfNow("settings.i232", "：socks5 在")}
                  <b>{tfNow("settings.i233", "关闭捕获")}</b>
                  {tfNow("settings.i234", "时依赖各命令行工具对")} <code>ALL_PROXY</code> {tfNow("settings.i349", "的支持（curl可用，部分工具可能忽略）； 若主要用 socks5，建议开启流量捕获——此路径由 MITM亲自拨号，工具无感知、稳定生效。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                <Label htmlFor="global-proxy" className="font-normal text-muted-foreground text-sm">
                  {tfNow("settings.i350", "代理地址")}
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="global-proxy"
                    autoComplete="off"
                    placeholder={tfNow(
                      "settings.i235",
                      "socks5://user:pass@host:1080 或 http://host:port（留空=直连）",
                    )}
                    value={globalProxyInput}
                    disabled={!loaded || savingGlobalProxy}
                    onChange={(e) => setGlobalProxyInput(e.target.value)}
                  />
                  <Button type="button" onClick={saveGlobalProxy} disabled={!loaded || savingGlobalProxy}>
                    {tfNow("common.save", "保存")}
                  </Button>
                </div>
                <p className="text-muted-foreground text-xs">
                  {savedGlobalProxy.trim()
                    ? tfNow("settings.i236", "已配置 · 所有目标流量经此代理出网")
                    : tfNow("settings.i237", "未配置 · 目标流量直连出网")}
                  {globalProxyInput.trim() !== savedGlobalProxy.trim() && (
                    <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-600 dark:text-amber-400">
                      {tfNow("settings.i351", "有未保存的更改 · 保存后生效")}
                    </span>
                  )}
                </p>
              </CardContent>
            </Card>
            {showAdvanced && (
              <Card className="order-16">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <DatabaseIcon className="size-4" />
                    {tfNow("settings.i352", "留存治理")}
                  </CardTitle>
                  <CardDescription>
                    {tfNow("settings.i353", "证据模式只清理")}<b>{tfNow("settings.i238", "未绑定证据")}</b>
                    {tfNow("settings.i354", "的流量；绑定到漏洞/证据的记录始终保留。LLM 审计按天数/行数上限分批清理，0=关闭。策略由后台巡检执行（每 6 小时），保存后不会立即删除。")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <div className="grid grid-cols-2 gap-3">
                    <label className="flex flex-col gap-1 text-sm">
                      <span>{tfNow("settings.i239", "证据模式保留（小时）")}</span>
                      <Input
                        type="number"
                        min={0}
                        max={8760}
                        className="font-mono text-sm"
                        value={retentionCfg.evidenceHours}
                        disabled={!loaded || savingRetention}
                        onChange={(e) => setRetentionCfg({ ...retentionCfg, evidenceHours: Number(e.target.value) })}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-sm">
                      <span>{tfNow("settings.i240", "证据模式上限（GB，0=不限）")}</span>
                      <Input
                        type="number"
                        min={0}
                        max={4096}
                        className="font-mono text-sm"
                        value={retentionCfg.evidenceMaxGB}
                        disabled={!loaded || savingRetention}
                        onChange={(e) => setRetentionCfg({ ...retentionCfg, evidenceMaxGB: Number(e.target.value) })}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-sm">
                      <span>{tfNow("settings.i241", "LLM 审计保留（天，0=关）")}</span>
                      <Input
                        type="number"
                        min={0}
                        max={3650}
                        className="font-mono text-sm"
                        value={retentionCfg.llmKeepDays}
                        disabled={!loaded || savingRetention}
                        onChange={(e) => setRetentionCfg({ ...retentionCfg, llmKeepDays: Number(e.target.value) })}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-sm">
                      <span>{tfNow("settings.i242", "LLM 审计行数上限（0=不限）")}</span>
                      <Input
                        type="number"
                        min={0}
                        max={10000000}
                        className="font-mono text-sm"
                        value={retentionCfg.llmMaxRows}
                        disabled={!loaded || savingRetention}
                        onChange={(e) => setRetentionCfg({ ...retentionCfg, llmMaxRows: Number(e.target.value) })}
                      />
                    </label>
                  </div>
                  <div>
                    <Button size="sm" onClick={saveRetention} disabled={!loaded || savingRetention}>
                      {savingRetention ? tfNow("common.saving", "保存中…") : tfNow("settings.i243", "保存留存策略")}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}
            {/* HTTPS 与证书：与「网络与流量」同区，跨两列。 */}
            <div className="order-17 lg:col-span-2">
              <TLSCard />
            </div>
          </div>
        </section>
        <section id="security" className="scroll-mt-24 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("settings.section.security")}
          </h2>
          <div className="grid grid-cols-1 items-stretch gap-4 md:gap-6 lg:grid-cols-2 [&_[data-slot=card]]:h-full [&_[data-slot=card-content]]:flex-1">
            <div className="order-13b lg:col-span-2 [&_[data-slot=card]]:h-full">
              <MFACard />
            </div>
            <div className="order-14 lg:col-span-2 [&_[data-slot=card]]:h-full">
              <HostAllowlistCard />
            </div>
            <div className="order-15 lg:col-span-2 [&_[data-slot=card]]:h-full">
              <PathPrefixCard />
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <ShieldCheckIcon className="size-4" />
                    {tfNow("settings.i355", "Agent 范围申请自动审批")}
                  </CardTitle>
                  <CardDescription>
                    {tfNow("settings.i356", "Agent 用 add_task_scope 申请扩大授权范围时的批准口径。危险范围校验始终生效：公共后缀、过宽网段（0.0.0.0/0 等）、疑似任务目标拼写变体的申请一律拒绝； Agent 可用remove_task_scope 撤回")}<b>{tfNow("settings.i244", "自己添加")}</b>
                    {tfNow("settings.i357", "的范围，运营者/导入/系统自动行受保护。")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex flex-col gap-2">
                    {[
                      [
                        "all",
                        tfNow("settings.i245", "Agent 自主审批（全部自动批准，默认）"),
                        tfNow("settings.i246", "申请即 approved；适合 SRC/众测等 Agent 自主推进场景"),
                      ],
                      [
                        "covered",
                        tfNow("settings.i247", "命中已批准归属才自动批准"),
                        tfNow(
                          "settings.i248",
                          "候选已被任务/企业已批准范围覆盖、或企业资产已登记时才批准，其余落 pending",
                        ),
                      ],
                      [
                        "off",
                        tfNow("settings.i249", "人工审批（逐条批准）"),
                        tfNow(
                          "settings.i250",
                          "Agent 申请落 pending，任务页「测试范围」卡逐条批准/拒绝；批准前不放行连接",
                        ),
                      ],
                    ].map(([v, label, desc]) => (
                      <label
                        key={v}
                        className="flex cursor-pointer items-start gap-3 rounded-md border border-border/60 p-3 text-sm"
                        data-checked={scopeAutoApprove === v}
                      >
                        <input
                          type="radio"
                          name="scope-auto-approve"
                          className="mt-0.5"
                          checked={scopeAutoApprove === v}
                          disabled={!loaded || saving}
                          onChange={() => saveScopeAutoApprove(v)}
                        />
                        <span>
                          <span className="font-medium">{label}</span>
                          <span className="block text-muted-foreground text-xs">{desc}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                  <p className="text-muted-foreground text-xs">
                    {tfNow("settings.i358", "当前口径：")}
                    {scopeAutoApprove === "all"
                      ? tfNow("settings.i251", "Agent 自主审批")
                      : scopeAutoApprove === "covered"
                        ? tfNow("settings.i252", "命中归属才批准")
                        : tfNow("settings.i253", "人工审批")}
                    {tfNow("settings.i359", "。 策略调宽后会自动把存量 pending 按新口径收口一次。")}
                  </p>
                </CardContent>
              </Card>
            </div>
          </div>
        </section>
        <section id="runtime" className="scroll-mt-24 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("settings.section.runtime")}
          </h2>
          <div className="grid grid-cols-1 items-stretch gap-4 md:gap-6 lg:grid-cols-2 [&_[data-slot=card]]:h-full [&_[data-slot=card-content]]:flex-1">
            <Card className="order-22">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <CpuIcon className="size-4" />
                  {tfNow("settings.i360", "工作并发 · Work Agent 数")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i361", "每个任务并发运行的工作 agent 数量（默认 3）。数值越大并发探测越多、消耗也越高。修改后")}
                  <b>{tfNow("settings.i254", "对之后启动的任务生效")}</b>{tfNow("settings.i362", "，正在运行的任务不受影响。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={1}
                    className="w-32 font-mono text-sm"
                    placeholder="3"
                    value={workers}
                    disabled={!loaded || savingWorkers}
                    onChange={(e) => setWorkers(e.target.value)}
                  />
                  <Button onClick={saveWorkers} disabled={!loaded || savingWorkers}>
                    {tfNow("common.save", "保存")}
                  </Button>
                </div>
              </CardContent>
            </Card>
            <Card className="order-23">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <TimerResetIcon className="size-4" />
                  {tfNow("settings.i363", "任务自动收尾")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i364", "跑到该结束就结束：")}<b>{tfNow("settings.i255", "连续 N 轮无新增")}</b>
                  {tfNow("settings.i365", "（facts/findings/已测资产都无增长，且没有在跑意图）、")}
                  <b>{tfNow("settings.i256", "覆盖率达标")}</b>
                  {tfNow("settings.i257", "（可关闭）、或达到")}
                  <b>{tfNow("settings.i258", "最大规划轮数")}</b>{tfNow("settings.i366", "时自动收尾。planner 判定目标达成（goal_met）且无在跑意图也会直接结束。收尾统一落")} <code>done</code>{tfNow("settings.i367", "，原因写入活动流；暂停/排队中的任务不判定。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <div className="flex items-center justify-between gap-4 rounded-lg border px-3 py-2">
                  <div className="flex flex-col">
                    <span className="text-sm font-medium">{tfNow("settings.i259", "启用自动收尾")}</span>
                    <span className="text-muted-foreground text-xs">
                      {tfNow("settings.i260", "关闭后只能靠任务超时或目标闭环结束")}
                    </span>
                  </div>
                  <Switch
                    checked={autoFinishEnabled}
                    disabled={!loaded || savingAutoFinish}
                    onCheckedChange={setAutoFinishEnabled}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{tfNow("settings.i261", "连续无新增轮数（2–20）")}</span>
                    <Input
                      type="number"
                      min={2}
                      max={20}
                      className="w-full font-mono text-sm sm:w-40"
                      value={autoFinishIdle}
                      disabled={!loaded || savingAutoFinish}
                      onChange={(e) => setAutoFinishIdle(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{tfNow("settings.i262", "最少规划轮数（1–50）")}</span>
                    <Input
                      type="number"
                      min={1}
                      max={50}
                      className="w-full font-mono text-sm sm:w-40"
                      value={autoFinishMin}
                      disabled={!loaded || savingAutoFinish}
                      onChange={(e) => setAutoFinishMin(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{tfNow("settings.i263", "覆盖率阈值 %（0 = 关闭）")}</span>
                    <Input
                      type="number"
                      min={0}
                      max={100}
                      className="w-full font-mono text-sm sm:w-40"
                      value={autoFinishCoverage}
                      disabled={!loaded || savingAutoFinish}
                      onChange={(e) => setAutoFinishCoverage(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{tfNow("settings.i264", "最大规划轮数（0 = 不限）")}</span>
                    <Input
                      type="number"
                      min={0}
                      max={500}
                      className="w-full font-mono text-sm sm:w-40"
                      value={autoFinishMax}
                      disabled={!loaded || savingAutoFinish}
                      onChange={(e) => setAutoFinishMax(e.target.value)}
                    />
                  </label>
                </div>
                <div>
                  <Button onClick={saveAutoFinish} disabled={!loaded || savingAutoFinish}>
                    {savingAutoFinish ? tfNow("common.saving", "保存中…") : tfNow("common.save", "保存")}
                  </Button>
                </div>
              </CardContent>
            </Card>
            <Card className="order-25">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <WalletIcon className="size-4" />
                  {tfNow("settings.i368", "任务级预算（token / USD / 墙钟）")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i369", "与意图级预算互补：本预算覆盖整个任务（planner 轮、压缩、报告等所有模型调用）。达到预警阈值时注入一次收敛提醒；达到 100% 直接收尾（不再跑终局规划轮）， 终态记「未完成」而非done。三项均为")} <b>{tfNow("ntf.i090", "0 = 不限")}</b>{tfNow("settings.i370", "；修改后每一轮规划前检查。 USD按内置参考价估算，部分模型无定价时按 0 计（仅作为下限）。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <div className="flex flex-wrap items-end gap-3">
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{tfNow("settings.i265", "任务 token 上限（0=不限）")}</span>
                    <Input
                      type="number"
                      min={0}
                      step={100000}
                      className="w-full font-mono text-sm sm:w-52"
                      value={taskBudgetTokens}
                      disabled={!loaded || savingTaskBudget}
                      onChange={(e) => setTaskBudgetTokens(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{tfNow("settings.i266", "任务 USD 上限（0=不限）")}</span>
                    <Input
                      type="number"
                      min={0}
                      step={0.01}
                      className="w-full font-mono text-sm sm:w-40"
                      value={taskBudgetUSD}
                      disabled={!loaded || savingTaskBudget}
                      onChange={(e) => setTaskBudgetUSD(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{tfNow("settings.i267", "任务墙钟上限（分钟，0=不限）")}</span>
                    <Input
                      type="number"
                      min={0}
                      max={10080}
                      className="w-full font-mono text-sm sm:w-48"
                      value={taskBudgetMinutes}
                      disabled={!loaded || savingTaskBudget}
                      onChange={(e) => setTaskBudgetMinutes(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{tfNow("settings.i268", "预警阈值（%，50–95）")}</span>
                    <Input
                      type="number"
                      min={50}
                      max={95}
                      className="w-full font-mono text-sm sm:w-32"
                      value={taskBudgetWarnPct}
                      disabled={!loaded || savingTaskBudget}
                      onChange={(e) => setTaskBudgetWarnPct(e.target.value)}
                    />
                  </label>
                </div>
                <div>
                  <Button onClick={saveTaskBudget} disabled={!loaded || savingTaskBudget}>
                    {savingTaskBudget ? tfNow("common.saving", "保存中…") : tfNow("common.save", "保存")}
                  </Button>
                </div>
              </CardContent>
            </Card>
            {showAdvanced && (
              <div className="order-21 lg:col-span-1 [&_[data-slot=card]]:h-full">
                <PeakValleyCard />
              </div>
            )}
            {showAdvanced && (
              <Card className="order-21">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <ShieldAlertIcon className="size-4" />
                    {tfNow("settings.i371", "操作约束注入")}
                  </CardTitle>
                  <CardDescription>
                    {tfNow("settings.i372", "开启后，把每个任务的")}<b>{tfNow("ov.constraintsTitle", "操作约束")}</b>
                    {tfNow("settings.i373", "（在任务总览「操作约束」里维护的 allow/deny 条目）拼进对应 Agent的系统提示，用来框定探索边界（如「仅测当前端口」「禁止爆破」）。")}
                    <br />
                    {tfNow("settings.i374", "可分别控制注入到")} <b>{tfNow("settings.i269", "规划者（planner）")}</b>
                    {tfNow("settings.i032", "与")} <b>{tfNow("settings.i270", "执行者（worker）")}</b>
                    {tfNow("settings.i375", "；默认都开。切换即时生效（下一轮读取），无需重建 Agent。关闭后该 Agent 不再看到约束。")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  <div className="flex items-center justify-between gap-4">
                    <Label htmlFor="inject-planner" className="font-normal text-muted-foreground text-sm">
                      {tfNow("settings.i376", "注入规划者（planner）")}
                      {injectPlanner ? tfNow("settings.i271", " · 已开启") : tfNow("settings.i272", " · 已关闭")}
                    </Label>
                    <Switch
                      id="inject-planner"
                      checked={injectPlanner}
                      disabled={!loaded}
                      onCheckedChange={toggleInjectPlanner}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <Label htmlFor="inject-worker" className="font-normal text-muted-foreground text-sm">
                      {tfNow("settings.i377", "注入执行者（worker）")}
                      {injectWorker ? tfNow("settings.i271", " · 已开启") : tfNow("settings.i272", " · 已关闭")}
                    </Label>
                    <Switch
                      id="inject-worker"
                      checked={injectWorker}
                      disabled={!loaded}
                      onCheckedChange={toggleInjectWorker}
                    />
                  </div>
                </CardContent>
              </Card>
            )}
            {showAdvanced && (
              <Card className="order-24">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <GaugeIcon className="size-4" />
                    {tfNow("settings.i378", "意图级软预算与重复调用拦截")}
                  </CardTitle>
                  <CardDescription>
                    {tfNow("settings.i379", "单条意图累计 token 到预算后，系统向运行中的 worker 注入一条")}
                    <b>{tfNow("settings.i273", "收尾提醒")}</b>{tfNow("settings.i380", "：停止扩大探索、把已有结论写回后结束（软提醒，不杀进程；任务超时与自动收尾仍是最终兜底）。 默认 300万——任务 5 实测单意图均值 ≈300 万，超出的意图通常是空转。")}
                    <br />
                    {tfNow("settings.i381", "重复调用拦截随此开关联动：同一工具+完全相同入参连续 3 次会被拦下并回喂纠正提示 （同一串最多拦 2次，之后放行兜底，不会卡死）。修改后")}<b>{tfNow("settings.i274", "对之后启动的意图生效")}</b>。
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  <div className="flex items-center justify-between gap-4 rounded-lg border px-3 py-2">
                    <div className="flex flex-col">
                      <span className="text-sm font-medium">{tfNow("settings.i275", "启用意图预算提醒")}</span>
                      <span className="text-muted-foreground text-xs">
                        {tfNow("settings.i276", "关闭后不注入提醒，也不做重复调用拦截")}
                      </span>
                    </div>
                    <Switch
                      checked={intentBudgetEnabled}
                      disabled={!loaded || savingIntentBudget}
                      onCheckedChange={setIntentBudgetEnabled}
                    />
                  </div>
                  <div className="flex flex-wrap items-end gap-3">
                    <label className="flex flex-col gap-1 text-sm">
                      <span>{tfNow("settings.i277", "单意图 token 预算（500000–20000000）")}</span>
                      <Input
                        type="number"
                        min={500000}
                        max={20000000}
                        step={100000}
                        className="w-full font-mono text-sm sm:w-48"
                        value={intentBudgetTokens}
                        disabled={!loaded || savingIntentBudget}
                        onChange={(e) => setIntentBudgetTokens(e.target.value)}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-sm">
                      <span>{tfNow("settings.i278", "墙钟预算（分钟，0=关）")}</span>
                      <Input
                        type="number"
                        min={0}
                        max={240}
                        className="w-full font-mono text-sm sm:w-32"
                        value={intentBudgetMinutes}
                        disabled={!loaded || savingIntentBudget}
                        onChange={(e) => setIntentBudgetMinutes(e.target.value)}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-sm">
                      <span>{tfNow("settings.i279", "超预算模式")}</span>
                      <Select value={intentBudgetMode} onValueChange={setIntentBudgetMode}>
                        <SelectTrigger className="w-40">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="soft">{tfNow("settings.i280", "soft（提醒一次）")}</SelectItem>
                          <SelectItem value="hard">{tfNow("settings.i281", "hard（强制收尾）")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </label>
                  </div>
                  <div>
                    <Button onClick={saveIntentBudget} disabled={!loaded || savingIntentBudget}>
                      {savingIntentBudget ? tfNow("common.saving", "保存中…") : tfNow("common.save", "保存")}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}
            <ResourceCard className="order-26 lg:col-span-2" />
          </div>
        </section>
        <section id="model" className="scroll-mt-24 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("settings.section.model")}
          </h2>
          <div className="grid grid-cols-1 items-stretch gap-4 md:gap-6 lg:grid-cols-2 [&_[data-slot=card]]:h-full [&_[data-slot=card-content]]:flex-1">
            {showAdvanced && (
              <Card className="order-32">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <CpuIcon className="size-4" />
                    {tfNow("settings.i382", "上下文压缩参数")}
                  </CardTitle>
                  <CardDescription>
                    {tfNow("settings.i383", "冷节点压缩（把已完成的探索结论压成摘要）是")}<b>{tfNow("settings.i282", "后台")}</b>{tfNow("settings.i384", "跑的，不阻塞 agent干活， 等久一点只影响摘要晚点落地。")}
                    <br />
                    <b>{tfNow("settings.i283", "输出预算")}</b>{tfNow("settings.i385", "是「思考 + 正文」共用的额度：思考型模型（强制 adaptivethinking 的那些）的思考长度随这个额度线性膨胀，额度给小了它会一直想、正文一个字都吐不出来 —— 实测1500 / 2048 / 4096 / 8192 全部得到空正文。默认 65536。")}
                    <br />
                    <b>{tfNow("settings.i284", "单块节点数上限")}</b>{tfNow("settings.i386", "决定一次请求里塞多少个节点：实测 9 个节点 3块里仍有 1 块失败， 6 个节点能稳定收尾。所以超大连通块必须切分。默认 6。")}
                    <br />
                    {tfNow("settings.i387", "两项填 0 即使用默认值。修改后")}<b>{tfNow("settings.i254", "对之后启动的任务生效")}</b>。
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Label htmlFor="compaction-tokens" className="w-40 shrink-0 text-sm">
                      {tfNow("settings.i388", "输出预算 (token)")}
                    </Label>
                    <Input
                      id="compaction-tokens"
                      type="number"
                      min={0}
                      step={1024}
                      className="w-full font-mono text-sm sm:w-40"
                      placeholder={tfNow("settings.i285", "0 = 默认 65536")}
                      value={compactionTokens}
                      disabled={!loaded || savingCompaction}
                      onChange={(e) => setCompactionTokens(e.target.value)}
                    />
                    <Label htmlFor="compaction-timeout" className="w-40 shrink-0 text-sm">
                      {tfNow("settings.i389", "单次超时 (秒)")}
                    </Label>
                    <Input
                      id="compaction-timeout"
                      type="number"
                      min={0}
                      step={60}
                      className="w-full font-mono text-sm sm:w-40"
                      placeholder={tfNow("settings.i286", "0 = 默认 1200")}
                      value={compactionTimeout}
                      disabled={!loaded || savingCompaction}
                      onChange={(e) => setCompactionTimeout(e.target.value)}
                    />
                    <Label htmlFor="compaction-members" className="w-40 shrink-0 text-sm">
                      {tfNow("settings.i284", "单块节点数上限")}
                    </Label>
                    <Input
                      id="compaction-members"
                      type="number"
                      min={0}
                      className="w-full font-mono text-sm sm:w-40"
                      placeholder={tfNow("settings.i287", "0 = 默认 6")}
                      value={compactionMembers}
                      disabled={!loaded || savingCompaction}
                      onChange={(e) => setCompactionMembers(e.target.value)}
                    />
                    <Button onClick={saveCompaction} disabled={!loaded || savingCompaction}>
                      {tfNow("common.save", "保存")}
                    </Button>
                  </div>
                  {/* B10:压缩器模型。规划器跑贵模型时，把机械的冷节点压缩钉在便宜模型上省钱;
                一次一发的设计让压缩对速度远比对话敏感，低价高速模型反而是更搭的选型。 */}
                  <div className="flex flex-wrap items-center gap-2">
                    <Label htmlFor="compactor-profile" className="w-40 text-sm">
                      {tfNow("settings.i390", "压缩器模型")}
                    </Label>
                    <Select value={compactorProfile} onValueChange={saveCompactorProfile}>
                      <SelectTrigger id="compactor-profile" className="w-72">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="0">{tfNow("settings.i288", "跟随规划器（默认）")}</SelectItem>
                        {llmProfileOpts.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <span className="text-muted-foreground text-xs">
                      {tfNow("settings.i391", "冷节点压缩是后台的一次性调用，适合钉在低价模型上省钱。钉住的配置被删/无 Key时自动落回跟随规划器；额度耗尽按绑定语义直接失败（换配置或改回「跟随规划器」）。")}
                    </span>
                  </div>
                </CardContent>
              </Card>
            )}
            {showAdvanced && (
              <Card className="order-31">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <FlaskConicalIcon className="size-4" />
                    {tfNow("settings.i392", "实验功能")}
                  </CardTitle>
                  <CardDescription>
                    {tfNow("settings.i393", "尚在验证中的机制，默认关闭。可能改变 Agent 行为或影响稳定性，请在了解影响后启用。")}
                    <br />
                    <b>{tfNow("settings.i289", "noa 上下文压缩")}</b>{tfNow("settings.i394", "：由模型主动压缩长对话历史（normav0.4.0）。开启后平台接入的四类 Agent（")}
                    <b>{tfNow("settings.i290", "规划者 / 执行者 / 主 Agent / 对话")}</b>{tfNow("settings.i395", "）改用 noa接管上下文，取代内置压缩，压缩原文会归档到任务工作目录下便于回溯。切换即时生效（对之后启动的运行生效），无需重建 Agent；关闭后立即恢复内置压缩。")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex items-center justify-between gap-4">
                  <Label htmlFor="noa-compaction" className="font-normal text-muted-foreground text-sm">
                    {tfNow("settings.i289", "noa 上下文压缩")}
                    {noaCompaction ? tfNow("settings.i271", " · 已开启") : tfNow("settings.i272", " · 已关闭")}
                  </Label>
                  <Switch
                    id="noa-compaction"
                    checked={noaCompaction}
                    disabled={!loaded}
                    onCheckedChange={toggleNoaCompaction}
                  />
                </CardContent>
              </Card>
            )}
          </div>
        </section>
        <section id="prefs" className="scroll-mt-24 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("settings.section.prefs")}
          </h2>
          <div className="grid grid-cols-1 items-stretch gap-4 md:gap-6 lg:grid-cols-2 [&_[data-slot=card]]:h-full [&_[data-slot=card-content]]:flex-1">
            <Card className="order-41">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <SearchIcon className="size-4" />
                  {tfNow("settings.i332", "网络搜索")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i333", "这是网络搜索的")}
                  <b>{tfNow("settings.i291", "总开关 + 来源配置")}</b>
                  {tfNow("settings.i292", "。开启后，才能在")}
                  <b>{tfNow("settings.i293", "每个 Agent 的配置")}</b>
                  {tfNow("settings.i334", "里单独选择是否启用")}
                  <b>web_search</b>
                  {tfNow("settings.i294", "（仅返回标题/链接/摘要，不抓取正文；抓取由 WebFetch 负责）。网络搜索")}
                  <b>{tfNow("settings.i295", "不走")}</b>
                  {tfNow("settings.i335", "记录代理，独立于流量捕获。")}
                  <br />
                  {tfNow("settings.i336", "来源可选 ")}
                  <b>DuckDuckGo（ddgs）</b>
                  {tfNow("settings.i296", "（无需 Key）、")}
                  <b>{tfNow("settings.i297", "Brave（免费版）")}</b>
                  {tfNow("settings.i337", "（需填写 Brave API Key）、 ")}
                  <b>Tavily</b>
                  {tfNow("settings.i298", "（需填写 Tavily API Key）或")} <b>DeepSeek</b>
                  {tfNow("settings.i338", "（复用当前 LLM 配置）。总开关关闭时，各 Agent 的网络搜索开关不可用。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <div className="flex items-center justify-between gap-4">
                  <Label htmlFor="web-search" className="font-normal text-muted-foreground text-sm">
                    {webSearch
                      ? tfNow("settings.i299", "总开关已开启 · 可在各 Agent 配置里单独启用")
                      : tfNow("settings.i300", "已关闭 · 各 Agent 无法启用网络搜索")}
                  </Label>
                  <Switch
                    id="web-search"
                    checked={webSearch}
                    disabled={!loaded || saving}
                    onCheckedChange={(v) => {
                      setWebSearch(v); // optimistic
                      saveWebSearch({ web_search_enabled: v });
                    }}
                  />
                </div>

                {webSearch && (
                  <div className="flex items-center justify-between gap-4">
                    <Label className="font-normal text-muted-foreground text-sm">
                      {tfNow("settings.i301", "搜索来源")}
                    </Label>
                    <Select
                      value={backend}
                      disabled={!loaded || saving}
                      onValueChange={(v) => {
                        setBackend(v); // optimistic
                        saveWebSearch({ web_search_backend: v });
                      }}
                    >
                      <SelectTrigger className="w-48 shrink-0">
                        <SelectValue placeholder={tfNow("settings.i302", "选择来源")} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="ddgs">
                          {tfNow("settings.i303", "DuckDuckGo（ddgs · 免费无 Key）")}
                        </SelectItem>
                        <SelectItem value="brave-free">{tfNow("settings.i304", "Brave（免费版 · 需 Key）")}</SelectItem>
                        <SelectItem value="tavily">{tfNow("settings.i305", "Tavily（需 Key）")}</SelectItem>
                        <SelectItem value="deepseek">{tfNow("settings.i306", "DeepSeek（官方）")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {webSearch && backend === "deepseek" && (
                  <div className="flex flex-col gap-3 rounded-md border border-border/60 bg-muted/30 p-3">
                    <p className="text-muted-foreground text-xs leading-relaxed">
                      {tfNow("settings.i396", "走")} <b>{tfNow("settings.i307", "DeepSeek 原生搜索接口")}</b>（<code>POST /v1/tools/search</code>
                      {tfNow("settings.i397", "）：按成功请求计费 （每 1000 次 5 元），")}<b>{tfNow("settings.i308", "不消耗模型调用")}</b>
                      {tfNow("settings.i309", "；query 原样下发，")}
                      <code>site:</code>/<code>lang:</code>/<code>after:</code>{" "}
                      {tfNow("settings.i398", "等官方搜索语法全部可用；摘要为节选，正文仍由 WebFetch 抓取。 优先使用下面独立保存的凭据，未配置Key 时回退")}<b>{tfNow("settings.i310", "激活的 LLM 配置")}</b>{tfNow("settings.i399", "（仅限官方 https 端点）。 官方域名强制https；第三方中转/内网网关允许 http（自行确认安全）。")}
                    </p>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="ds-base-url" className="font-normal text-muted-foreground text-sm">
                        {tfNow("settings.i400", "Base URL（留空 = https://api.deepseek.com；根地址 / /v1 / 完整端点均可）")}
                      </Label>
                      <Input
                        id="ds-base-url"
                        autoComplete="off"
                        placeholder="https://api.deepseek.com"
                        value={dsBaseUrl}
                        disabled={!loaded || saving}
                        onChange={(e) => setDsBaseUrl(e.target.value)}
                      />
                      <p className="text-muted-foreground text-xs">
                        {tfNow("settings.i401", "实际请求：")}<code className="font-mono">{dsEndpointPreview}</code>
                      </p>
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="ds-api-key" className="font-normal text-muted-foreground text-sm">
                        Search API Key
                        {dsKeySet && (
                          <span className="ml-2 text-success text-xs">{tfNow("dashboard.configured", "已配置")}</span>
                        )}
                      </Label>
                      <div className="flex items-center gap-2">
                        <Input
                          id="ds-api-key"
                          type="password"
                          autoComplete="off"
                          placeholder={
                            dsKeySet
                              ? tfNow("settings.i311", "已配置（留空则不变）")
                              : tfNow("settings.i312", "输入 DeepSeek Search API Key")
                          }
                          value={dsKeyInput}
                          disabled={!loaded || saving}
                          onChange={(e) => setDsKeyInput(e.target.value)}
                        />
                        <Button type="button" onClick={saveDsCreds} disabled={!loaded || saving}>
                          {tfNow("common.save", "保存")}
                        </Button>
                      </div>
                      <p className="text-muted-foreground text-xs">
                        {tfNow("settings.i402", "未配置 Key 且激活的 LLM 配置不是 DeepSeek 官方 https 端点时，web_search 工具不会注入。")}
                      </p>
                    </div>
                  </div>
                )}

                {webSearch && backend === "brave-free" && (
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="brave-key" className="font-normal text-muted-foreground text-sm">
                      Brave Search API Key
                      {braveKeySet && (
                        <span className="ml-2 text-success text-xs">{tfNow("dashboard.configured", "已配置")}</span>
                      )}
                    </Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="brave-key"
                        type="password"
                        autoComplete="off"
                        placeholder={
                          braveKeySet
                            ? tfNow("settings.i311", "已配置（留空则不变）")
                            : tfNow("settings.i313", "输入 Brave API Key")
                        }
                        value={braveKeyInput}
                        disabled={!loaded || savingKey}
                        onChange={(e) => setBraveKeyInput(e.target.value)}
                      />
                      <Button
                        type="button"
                        onClick={saveBraveKey}
                        disabled={!loaded || savingKey || braveKeyInput.trim() === ""}
                      >
                        {tfNow("common.save", "保存")}
                      </Button>
                    </div>
                    {braveNeedsKey && (
                      <p className="text-warning text-xs">
                        {tfNow("settings.i403", "已选择 Brave 但尚未配置 Key —— 在保存 Key 之前，搜索工具不会启用。")}
                      </p>
                    )}
                    <p className="text-muted-foreground text-xs">
                      {tfNow("settings.i404", "免费版额度约 2,000 次/月。前往 https://brave.com/search/api/ 获取 Key。")}
                    </p>
                  </div>
                )}

                {webSearch && backend === "tavily" && (
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="tavily-key" className="font-normal text-muted-foreground text-sm">
                      Tavily Search API Key
                      {tavilyKeySet && (
                        <span className="ml-2 text-success text-xs">{tfNow("dashboard.configured", "已配置")}</span>
                      )}
                    </Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="tavily-key"
                        type="password"
                        autoComplete="off"
                        placeholder={
                          tavilyKeySet
                            ? tfNow("settings.i311", "已配置（留空则不变）")
                            : tfNow("settings.i314", "输入 Tavily API Key（tvly-…）")
                        }
                        value={tavilyKeyInput}
                        disabled={!loaded || savingTavilyKey}
                        onChange={(e) => setTavilyKeyInput(e.target.value)}
                      />
                      <Button
                        type="button"
                        onClick={saveTavilyKey}
                        disabled={!loaded || savingTavilyKey || tavilyKeyInput.trim() === ""}
                      >
                        {tfNow("common.save", "保存")}
                      </Button>
                    </div>
                    {webSearch && backend === "tavily" && !tavilyKeySet && (
                      <p className="text-amber-500 text-xs">
                        {tfNow("settings.i405", "已选择 Tavily 但尚未配置 Key —— 在保存 Key 之前，搜索工具不会启用。")}
                      </p>
                    )}
                    <p className="text-muted-foreground text-xs">{tfNow("settings.i406", "前往 https://tavily.com 注册并获取 API Key。")}</p>
                  </div>
                )}

                {webSearch && (
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="ws-proxy" className="font-normal text-muted-foreground text-sm">
                      {tfNow("settings.i407", "出口代理（可选）")}
                    </Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="ws-proxy"
                        autoComplete="off"
                        placeholder={tfNow("settings.i315", "http://host:port 或 socks5://host:port（留空=直连）")}
                        value={proxyInput}
                        disabled={!loaded || savingProxy}
                        onChange={(e) => setProxyInput(e.target.value)}
                      />
                      <Button type="button" onClick={saveProxy} disabled={!loaded || savingProxy}>
                        {tfNow("common.save", "保存")}
                      </Button>
                    </div>
                    <p className="text-muted-foreground text-xs">
                      {tfNow("settings.i408", "独立出口代理，仅用于访问搜索端点（VPN/SOCKS 等）。与记录流量的 MITM代理无关；网络不通时经此代理访问。")}
                    </p>
                  </div>
                )}

                {webSearch && (
                  <div className="flex items-center justify-between gap-4 border-t pt-4">
                    <p className="text-muted-foreground text-xs">
                      {tfNow("settings.i409", "用当前配置（来源 + 代理 + Key）实际搜索一次「test」，验证是否可用。")}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={runTest}
                      disabled={!loaded || testing}
                      className="shrink-0"
                    >
                      {testing ? tfNow("mcp.i026", "测试中…") : tfNow("settings.i316", "测试搜索")}
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
            <Card className="order-43">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <KeyboardIcon className="size-4" />
                  {tfNow("settings.i410", "会话输入框发送键位")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i411", "对话页与任务详情的主 Agent 会话输入框共用此设置，选择后立即生效、无需保存。")}
                  <br />
                  {tfNow("settings.i412", "该偏好")}<b>{tfNow("settings.i317", "只存在本浏览器")}</b>
                  {tfNow("settings.i413", "，不随账号同步，换浏览器或清理站点数据后需重新设置。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex items-center justify-between gap-4">
                <Label htmlFor="chat-send-mode" className="font-normal text-muted-foreground text-sm">
                  {tfNow("settings.i414", "发送方式")}
                </Label>
                <Select value={sendMode} onValueChange={(v) => setChatSendMode(v as ChatSendMode)}>
                  <SelectTrigger id="chat-send-mode" className="w-72">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CHAT_SEND_MODE_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </CardContent>
            </Card>
            <Card className="order-15">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <DatabaseIcon className="size-4" />
                  {tfNow("settings.i415", "证据附件限额")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i416", "每个任务的证据附件件数与总量上限（#45/#50）。留空/0 = 恢复默认（300 件 / 500MB）。长任务触顶后")}
                  <code>save_evidence</code> {tfNow("settings.i417", "会失败，可在任务页删除旧附件释放配额，或在这里调高。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    className="w-40"
                    inputMode="numeric"
                    placeholder={tfNow("settings.i318", "件数（默认 300）")}
                    value={artMaxCount}
                    disabled={!loaded || savingArtifactQuota}
                    onChange={(e) => setArtMaxCount(e.target.value.replace(/[^0-9]/g, ""))}
                  />
                  <Input
                    className="w-44"
                    inputMode="numeric"
                    placeholder={tfNow("settings.i319", "总量 MB（默认 500）")}
                    value={artMaxBytes}
                    disabled={!loaded || savingArtifactQuota}
                    onChange={(e) => setArtMaxBytes(e.target.value.replace(/[^0-9]/g, ""))}
                  />
                  <Button type="button" onClick={saveArtifactQuota} disabled={!loaded || savingArtifactQuota}>
                    {tfNow("common.save", "保存")}
                  </Button>
                </div>
              </CardContent>
            </Card>
            {showAdvanced && (
              <Card className="order-42">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <RadioTowerIcon className="size-4" />
                    {tfNow("settings.i418", "自定义脚本 · Python 解释器")}
                  </CardTitle>
                  <CardDescription>
                    {tfNow("ag.custom", "自定义")} <b>script</b> {tfNow("settings.i419", "类型工具用它跑 Python。开机会自动检测（python3 优先）；此处可手填 venv /特定版本的绝对路径，留空则运行时自动检测。")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex items-center gap-2">
                    <Input
                      className="font-mono text-sm"
                      placeholder={tfNow("settings.i320", "/usr/bin/python3（留空=自动检测）")}
                      value={pyInterp}
                      disabled={!loaded || saving}
                      onChange={(e) => setPyInterp(e.target.value)}
                    />
                    <Button variant="outline" onClick={detectPython} disabled={!loaded || saving}>
                      {tfNow("settings.i420", "重新检测")}
                    </Button>
                    <Button onClick={savePython} disabled={!loaded || saving}>
                      {tfNow("common.save", "保存")}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        </section>
        <section id="maintenance" className="scroll-mt-24 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("settings.section.maintenance")}
          </h2>
          <div className="grid grid-cols-1 items-stretch gap-4 md:gap-6 lg:grid-cols-2 [&_[data-slot=card]]:h-full [&_[data-slot=card-content]]:flex-1">
            <Card className="order-51">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <SearchIcon className="size-4" />
                  {tfNow("settings.i421", "诊断与排障")}
                </CardTitle>
                <CardDescription>
                  {tfNow("settings.i422", "导出诊断包：设置、运行指标、任务/目标/意图、执行轨迹、漏洞/事实、事件时间线、 分层日志（panic聚合）、流量/代理/LLM 统计与数据完整性自检，打包为一个 zip。出问题时把这份文件发给开发即可定位，无需登录服务器（不含 LLM/代理凭据、流量与证据正文）。")}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-1 flex-col justify-center gap-4">
                <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
                  <div className="min-w-0">
                    <div className="text-sm">{tfNow("settings.i321", "包含详细执行轨迹")}</div>
                    <div className="text-muted-foreground text-xs">
                      {tfNow("settings.i423", "带 worker 逐步工具轨迹（参数只保留形状摘要，不含命令/流量正文）与更大日志窗口，体积可达 50MB。")}
                    </div>
                  </div>
                  <Switch checked={diagDetail} onCheckedChange={setDiagDetail} disabled={exportingDiag} />
                </div>
                <Button size="sm" variant="outline" onClick={exportDiagnostics} disabled={!loaded || exportingDiag}>
                  {exportingDiag ? tfNow("fd.exporting", "导出中…") : tfNow("settings.i322", "导出诊断包（zip）")}
                </Button>
              </CardContent>
            </Card>
          </div>
        </section>
      </div>
    </div>
  );
}
