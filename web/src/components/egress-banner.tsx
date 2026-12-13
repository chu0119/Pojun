"use client";

import * as React from "react";

import Link from "next/link";

import { ShieldAlertIcon, ShieldXIcon } from "lucide-react";

import { api } from "@/lib/api";
import type { EgressStatus } from "@/lib/types";

const POLL_MS = 15_000;

const SOURCE_LABEL: Record<EgressStatus["source"], string> = {
  recording: "录制代理",
  pool: "代理池",
  global: "全局代理",
  "strict-block": "严格出口阻断",
  "recording-unavailable": "录制代理未启动",
  direct: "直连",
};

/**
 * 常驻出口横幅：只在「被严格出口阻断（红色）」或「本会直连泄漏（琥珀色）」时出现。
 * 每 15s 轮询只读状态端点（Peek，不推进轮换、不占租约）。不做关闭按钮——
 * 出口异常是安全状态，不允许被手动隐藏。
 */
export function EgressBanner() {
  const [status, setStatus] = React.useState<EgressStatus | null>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      api
        .egressStatus()
        .then((s) => {
          if (!alive) return;
          setStatus(s);
          setFailed(false);
        })
        .catch(() => {
          if (!alive) return;
          setFailed(true);
        })
        .finally(() => {
          if (alive) timer = setTimeout(tick, POLL_MS);
        });
    };
    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  if (!status || failed) return null;
  const blocked = status.blocked;
  const leaking = !blocked && !!status.leaking;
  if (!blocked && !leaking) return null;

  return (
    <div
      role="alert"
      className={
        blocked
          ? "flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-destructive text-xs lg:px-6"
          : "flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/30 bg-warning/10 px-4 py-2 text-warning text-xs lg:px-6"
      }
    >
      {blocked ? <ShieldXIcon className="size-4 shrink-0" /> : <ShieldAlertIcon className="size-4 shrink-0" />}
      <span className="font-medium">{blocked ? "严格出口已阻断目标流量" : "目标流量将直连（出口泄漏风险）"}</span>
      <span className="min-w-0 break-words">
        {status.reason ||
          (blocked ? "没有可用的出口代理" : `已配置出口但本次解析为直连（来源：${SOURCE_LABEL[status.source]}）`)}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-3">
        <Link className="underline underline-offset-2 hover:no-underline" href="/system/proxypool">
          代理池
        </Link>
        <Link className="underline underline-offset-2 hover:no-underline" href="/system/settings">
          出口设置
        </Link>
      </span>
    </div>
  );
}
