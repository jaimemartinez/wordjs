"use client";

import React from "react";
import { useI18n } from "@/contexts/I18nContext";
import { plural } from "@/lib/i18n";
import { Button, ButtonLink, StatusBadge } from "@/components/ui";

export interface LinkEntry { id: number; title: string; type: string }
/** One address of GET /seo/links. `kind`, `state` and `reason` are null for an ignored one the last check did not find. */
export interface LinkItem {
    address: string; kind: "link" | "image" | "media" | null; state: "broken" | "unverified" | null; reason: string | null;
    status: number | null; entryCount: number; entries: LinkEntry[]; ignored: boolean;
}

export const fill = (text: string, vars: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

/** Only a web address or a path of this site becomes a link. */
const isOpenable = (address: string) => /^https?:\/\//i.test(address) || /^\/(?![/\\])/.test(address);

/** One address: what is wrong with it, the pages that hold it (each opens its editor) and Ignore. */
export function LinkRow({ item, busy, onIgnore }: { item: LinkItem; busy: boolean; onIgnore: () => void }) {
    const { t } = useI18n();
    const more = item.entryCount - item.entries.length;
    return (
        <li className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start sm:justify-between sm:px-6">
            <div className="min-w-0 space-y-1.5">
                {isOpenable(item.address)
                    ? <a href={item.address} target="_blank" rel="noopener noreferrer nofollow" className="block break-all text-sm font-semibold text-blue-700 hover:underline">{item.address}</a>
                    : <span className="block break-all text-sm font-semibold text-gray-900">{item.address}</span>}
                <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
                    {item.kind && <StatusBadge status={item.state === "broken" ? "error" : "pending"} label={t(`links.kind.${item.kind}`)} />}
                    <span>{item.reason ? fill(t(`links.reason.${item.reason}`), { status: item.status ?? "" }) : t("links.notInReport")}</span>
                </div>
                {item.entries.length > 0 && (
                    <div className="text-sm text-gray-600">
                        <span>{fill(plural(t, "links.found", item.entryCount), { n: item.entryCount })}</span>
                        <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                            {item.entries.map((e) => (
                                <li key={e.id} className="max-w-full">
                                    <ButtonLink variant="link" icon="fa-pen" href={`/admin/${e.type === "page" ? "pages" : "posts"}/${e.id}`} className="max-w-full break-words pointer-coarse:min-h-11">
                                        {fill(t("links.edit"), { title: e.title || t("links.untitled") })}
                                    </ButtonLink>
                                </li>
                            ))}
                            {more > 0 && <li className="self-center">{fill(t("links.more"), { n: more })}</li>}
                        </ul>
                    </div>
                )}
            </div>
            <Button size="sm" variant="ghost" className="shrink-0 self-start" loading={busy} onClick={onIgnore}
                aria-label={fill(t(item.ignored ? "links.restoreOne" : "links.ignoreOne"), { address: item.address })}>
                {t(item.ignored ? "links.restore" : "links.ignore")}
            </Button>
        </li>
    );
}
