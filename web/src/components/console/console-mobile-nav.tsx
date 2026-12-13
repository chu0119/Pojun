"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { CONSOLE_DOMAINS, domainForPath } from "./console-nav";

export function ConsoleMobileNav() {
  const pathname = usePathname();
  const activeId = domainForPath(pathname).domain.id;

  return (
    <nav className="c-mobile-nav" aria-label="作战域">
      {CONSOLE_DOMAINS.map((domain) => {
        const Icon = domain.icon;
        return (
          <Link prefetch={false} key={domain.id} href={domain.home} data-active={domain.id === activeId}>
            <Icon aria-hidden />
            {domain.label}
          </Link>
        );
      })}
    </nav>
  );
}
