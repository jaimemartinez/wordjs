"use client";

/**
 * Admin → Broken links (/admin/site-health/links). Backend: /seo/links over core/link-check.
 *
 * What the last check found in the site's published pages: addresses that do not work and addresses that
 * could not be verified, each with the pages that hold it. A check is asked for here (or runs weekly) and is
 * done by the server's scheduler, so the screen only follows its progress. Every site of a network has its own.
 */

import React, { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost, apiPut } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/contexts/ToastContext";
import { useI18n } from "@/contexts/I18nContext";
import { registerTranslations } from "@/lib/i18n";
import { PageHeader, Card, EmptyState, Button, Pagination, Switch, Tabs } from "@/components/ui";
import { LinkRow, fill, type LinkItem } from "./LinkRow";

type Filter = "broken" | "unverified" | "ignored";
interface Overview {
    settings: { external: boolean; weekly: boolean; nextRun: number | null };
    scan: { status: "queued" | "running"; requestedAt: number; done: number; total: number; stalled: boolean } | null;
    report: { startedAt: number; finishedAt: number; external: boolean; limited: boolean; counts: { entries: number; addresses: number; broken: number; unverified: number; unchecked: number } } | null;
    totals: Record<Filter, number>;
    /** The page shown: the last one when the page asked for no longer exists. */
    page: number; perPage: number; total: number; items: LinkItem[];
}

const POLL_MS = 5000;

registerTranslations({
    es: {
        "links.title": "Enlaces rotos",
        "links.subtitle": "Los enlaces y las imágenes de tus páginas publicadas que no funcionan",
        "links.check": "Comprobar ahora",
        "links.checking": "Comprobando…",
        "links.queued": "La comprobación empezará en menos de un minuto.",
        "links.running": "Comprobando: {done} de {total} páginas leídas. Puedes salir de esta pantalla.",
        "links.stalled": "La comprobación lleva un rato sin avanzar.",
        "links.resume": "Continuar",
        "links.started": "Comprobación solicitada.",
        "links.last": "Última comprobación: {at} · Páginas leídas: {entries} · Direcciones: {addresses} · Sin comprobar: {unchecked}",
        "links.lastInternal": "Esa comprobación no contactó con otros sitios.",
        "links.limited": "El sitio supera los límites de una comprobación: algunas direcciones quedaron sin comprobar o fuera de la lista.",
        "links.never": "Todavía no se ha hecho ninguna comprobación.",
        "links.neverHelp": "Pulsa «Comprobar ahora» para buscar enlaces e imágenes que no funcionan.",
        "links.settings": "Qué se comprueba y cuándo",
        "links.external": "Comprobar también las direcciones de otros sitios",
        "links.externalHelp": "Tu servidor contactará con los sitios que enlazas, con una consulta por segundo como máximo a cada uno y sin enviar datos de tus visitantes. Si lo desactivas, solo se comprueban las direcciones de este sitio.",
        "links.weekly": "Comprobar cada semana",
        "links.weeklyHelp": "Te avisaremos en el panel cuando aparezcan enlaces rotos nuevos.",
        "links.next": "Próxima comprobación: {at}.",
        "links.scope": "Se leen las páginas y entradas publicadas que cualquiera puede ver. No se revisan la cabecera, el pie, los menús, los widgets ni el contenido que añaden los plugins.",
        "links.filter": "Resultados",
        "links.tab.broken": "Rotos",
        "links.tab.unverified": "Sin verificar",
        "links.tab.ignored": "Ignorados",
        "links.unverifiedHelp": "Estas direcciones no dieron una respuesta clara. Pueden funcionar para tus visitantes: ábrelas para comprobarlo.",
        "links.empty.broken": "No hay enlaces rotos",
        "links.empty.unverified": "No hay direcciones sin verificar",
        "links.empty.ignored": "No has ignorado ninguna dirección",
        "links.kind.link": "Enlace",
        "links.kind.image": "Imagen",
        "links.kind.media": "Vídeo, audio o inserción",
        "links.reason.http": "El sitio respondió con el código {status}",
        "links.reason.not_found": "No existe en este sitio",
        "links.reason.not_published": "Existe en este sitio, pero no está publicada",
        "links.reason.unknown_host": "Ese dominio no existe",
        "links.reason.timeout": "El sitio tardó demasiado en responder",
        "links.reason.rate_limited": "El sitio pidió no recibir más consultas",
        "links.reason.redirect": "Redirige demasiadas veces o a una dirección no válida",
        "links.reason.certificate": "Problema con el certificado de seguridad del sitio",
        "links.reason.private_address": "Es una dirección de red privada: no se consulta",
        "links.reason.port": "Usa un puerto que no se consulta",
        "links.reason.no_answer": "No se pudo conectar",
        "links.notInReport": "No aparece en la última comprobación",
        "links.found": "Está en {n} páginas:",
        "links.found.one": "Está en 1 página:",
        "links.edit": "Editar «{title}»",
        "links.untitled": "sin título",
        "links.more": "y {n} más",
        "links.ignore": "Ignorar",
        "links.ignoreOne": "Ignorar {address}",
        "links.restore": "Dejar de ignorar",
        "links.restoreOne": "Dejar de ignorar {address}",
        "links.ignored": "Dirección ignorada.",
        "links.restored": "La dirección vuelve a la lista.",
        "links.saved": "Guardado.",
        "links.failed": "No se pudo completar la acción.",
        "links.loadFailed": "No se pudo cargar el resultado.",
        "links.retry": "Reintentar",
        "links.forbiddenTitle": "Solo para administradores",
        "links.forbiddenDescription": "Tu cuenta no puede ver esta pantalla.",
    },
    en: {
        "links.title": "Broken links",
        "links.subtitle": "The links and images in your published pages that do not work",
        "links.check": "Check now",
        "links.checking": "Checking…",
        "links.queued": "The check starts in less than a minute.",
        "links.running": "Checking: {done} of {total} pages read. You can leave this screen.",
        "links.stalled": "The check has not moved for a while.",
        "links.resume": "Continue",
        "links.started": "Check requested.",
        "links.last": "Last check: {at} · Pages read: {entries} · Addresses: {addresses} · Not checked: {unchecked}",
        "links.lastInternal": "That check did not contact other sites.",
        "links.limited": "The site is larger than one check covers: some addresses were not checked or are not listed.",
        "links.never": "No check has been made yet.",
        "links.neverHelp": "Press “Check now” to look for links and images that do not work.",
        "links.settings": "What is checked, and when",
        "links.external": "Also check addresses of other sites",
        "links.externalHelp": "Your server will contact the sites you link to, at most once per second each, without sending your visitors' data. When off, only this site's own addresses are checked.",
        "links.weekly": "Check every week",
        "links.weeklyHelp": "A notice in the panel tells you when new broken links appear.",
        "links.next": "Next check: {at}.",
        "links.scope": "Published pages and posts that anyone can see are read. The header, the footer, menus, widgets and content added by plugins are not.",
        "links.filter": "Results",
        "links.tab.broken": "Broken",
        "links.tab.unverified": "Not verified",
        "links.tab.ignored": "Ignored",
        "links.unverifiedHelp": "These addresses gave no clear answer. They may work for your visitors: open them to find out.",
        "links.empty.broken": "No broken links",
        "links.empty.unverified": "No unverified addresses",
        "links.empty.ignored": "You have not ignored any address",
        "links.kind.link": "Link",
        "links.kind.image": "Image",
        "links.kind.media": "Video, audio or embed",
        "links.reason.http": "The site answered with code {status}",
        "links.reason.not_found": "It does not exist on this site",
        "links.reason.not_published": "It exists on this site but is not published",
        "links.reason.unknown_host": "That domain does not exist",
        "links.reason.timeout": "The site took too long to answer",
        "links.reason.rate_limited": "The site asked for no more requests",
        "links.reason.redirect": "It redirects too many times, or to an invalid address",
        "links.reason.certificate": "Problem with the site's security certificate",
        "links.reason.private_address": "It is a private network address: it is not contacted",
        "links.reason.port": "It uses a port that is not contacted",
        "links.reason.no_answer": "Could not connect",
        "links.notInReport": "Not in the last check",
        "links.found": "Found in {n} pages:",
        "links.found.one": "Found in 1 page:",
        "links.edit": "Edit “{title}”",
        "links.untitled": "untitled",
        "links.more": "and {n} more",
        "links.ignore": "Ignore",
        "links.ignoreOne": "Ignore {address}",
        "links.restore": "Stop ignoring",
        "links.restoreOne": "Stop ignoring {address}",
        "links.ignored": "Address ignored.",
        "links.restored": "The address is back in the list.",
        "links.saved": "Saved.",
        "links.failed": "The action could not be completed.",
        "links.loadFailed": "The result could not be loaded.",
        "links.retry": "Try again",
        "links.forbiddenTitle": "Administrators only",
        "links.forbiddenDescription": "Your account cannot see this screen.",
    },
    pt: {
        "links.title": "Links quebrados",
        "links.subtitle": "Os links e as imagens das suas páginas publicadas que não funcionam",
        "links.check": "Verificar agora",
        "links.checking": "Verificando…",
        "links.queued": "A verificação começa em menos de um minuto.",
        "links.running": "Verificando: {done} de {total} páginas lidas. Você pode sair desta tela.",
        "links.stalled": "A verificação não avança há algum tempo.",
        "links.resume": "Continuar",
        "links.started": "Verificação solicitada.",
        "links.last": "Última verificação: {at} · Páginas lidas: {entries} · Endereços: {addresses} · Não verificados: {unchecked}",
        "links.lastInternal": "Essa verificação não contatou outros sites.",
        "links.limited": "O site ultrapassa os limites de uma verificação: alguns endereços não foram verificados ou ficaram fora da lista.",
        "links.never": "Nenhuma verificação foi feita ainda.",
        "links.neverHelp": "Pressione “Verificar agora” para procurar links e imagens que não funcionam.",
        "links.settings": "O que é verificado, e quando",
        "links.external": "Verificar também os endereços de outros sites",
        "links.externalHelp": "Seu servidor contatará os sites para os quais você aponta, no máximo uma vez por segundo cada um, sem enviar dados dos seus visitantes. Se desativar, só os endereços deste site são verificados.",
        "links.weekly": "Verificar toda semana",
        "links.weeklyHelp": "Um aviso no painel informa quando aparecem novos links quebrados.",
        "links.next": "Próxima verificação: {at}.",
        "links.scope": "São lidas as páginas e os posts publicados que qualquer pessoa pode ver. O cabeçalho, o rodapé, os menus, os widgets e o conteúdo acrescentado por plugins não são verificados.",
        "links.filter": "Resultados",
        "links.tab.broken": "Quebrados",
        "links.tab.unverified": "Não confirmados",
        "links.tab.ignored": "Ignorados",
        "links.unverifiedHelp": "Estes endereços não deram uma resposta clara. Podem funcionar para os seus visitantes: abra-os para conferir.",
        "links.empty.broken": "Nenhum link quebrado",
        "links.empty.unverified": "Nenhum endereço por confirmar",
        "links.empty.ignored": "Você não ignorou nenhum endereço",
        "links.kind.link": "Link",
        "links.kind.image": "Imagem",
        "links.kind.media": "Vídeo, áudio ou incorporação",
        "links.reason.http": "O site respondeu com o código {status}",
        "links.reason.not_found": "Não existe neste site",
        "links.reason.not_published": "Existe neste site, mas não está publicado",
        "links.reason.unknown_host": "Esse domínio não existe",
        "links.reason.timeout": "O site demorou demais para responder",
        "links.reason.rate_limited": "O site pediu para não receber mais pedidos",
        "links.reason.redirect": "Redireciona vezes demais ou para um endereço inválido",
        "links.reason.certificate": "Problema com o certificado de segurança do site",
        "links.reason.private_address": "É um endereço de rede privada: não é contatado",
        "links.reason.port": "Usa uma porta que não é contatada",
        "links.reason.no_answer": "Não foi possível conectar",
        "links.notInReport": "Não aparece na última verificação",
        "links.found": "Está em {n} páginas:",
        "links.found.one": "Está em 1 página:",
        "links.edit": "Editar “{title}”",
        "links.untitled": "sem título",
        "links.more": "e mais {n}",
        "links.ignore": "Ignorar",
        "links.ignoreOne": "Ignorar {address}",
        "links.restore": "Deixar de ignorar",
        "links.restoreOne": "Deixar de ignorar {address}",
        "links.ignored": "Endereço ignorado.",
        "links.restored": "O endereço voltou para a lista.",
        "links.saved": "Salvo.",
        "links.failed": "Não foi possível concluir a ação.",
        "links.loadFailed": "Não foi possível carregar o resultado.",
        "links.retry": "Tentar novamente",
        "links.forbiddenTitle": "Somente para administradores",
        "links.forbiddenDescription": "Sua conta não pode ver esta tela.",
    },
});

const when = (ms: number) => new Date(ms).toLocaleString();

export default function BrokenLinksPage() {
    const { t } = useI18n();
    const { user } = useAuth();
    const { addToast } = useToast();
    const forbidden = !!user && user.role !== "administrator";

    const [data, setData] = useState<Overview | null>(null);
    const [filter, setFilter] = useState<Filter>("broken");
    const [page, setPage] = useState(1);
    const [busy, setBusy] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);

    const fetchPage = useCallback(() => apiGet<Overview>(`/seo/links?filter=${filter}&page=${page}`), [filter, page]);
    const refresh = useCallback(async () => {
        try { setData(await fetchPage()); setFailed(false); } catch { setFailed(true); }
    }, [fetchPage]);

    const scanning = !!data?.scan;
    useEffect(() => {
        if (forbidden || !user) return;
        // An answer for a filter or page the reader has already left is dropped.
        let live = true;
        const load = () => fetchPage().then((d) => { if (live) { setData(d); setFailed(false); } }).catch(() => { if (live) setFailed(true); });
        load();
        const timer = scanning ? setInterval(load, POLL_MS) : undefined;
        return () => { live = false; if (timer) clearInterval(timer); };
    }, [forbidden, user, fetchPage, scanning]);

    const pages = data ? Math.max(1, Math.ceil(data.total / data.perPage)) : 1;

    const act = async (key: string, run: () => Promise<unknown>, done: string) => {
        setBusy(key);
        try {
            await run();
            addToast(done, "success");
            await refresh();
        } catch (e) {
            addToast((e instanceof Error && e.message) || t("links.failed"), "error");
        } finally {
            setBusy(null);
        }
    };
    const check = () => act("scan", () => apiPost("/seo/links/scan", {}), t("links.started"));
    const save = (change: Partial<Record<"weekly" | "external", boolean>>) => act("settings", () => apiPut("/seo/links/schedule", change), t("links.saved"));
    const ignore = (item: LinkItem) => act(item.address, () => apiPost("/seo/links/ignore", { address: item.address, ignored: !item.ignored }), t(item.ignored ? "links.restored" : "links.ignored"));

    const shell = (children: React.ReactNode, actions?: React.ReactNode) => (
        <div className="px-4 py-6 sm:p-8 md:p-12 h-full overflow-auto bg-gray-50/50 min-h-full animate-in fade-in duration-500">
            <PageHeader title={t("links.title")} subtitle={t("links.subtitle")} icon="fa-link-slash" actions={actions} />
            {children}
        </div>
    );

    if (forbidden) {
        return shell(
            <Card variant="default" padding="none">
                <EmptyState icon="fa-lock" title={t("links.forbiddenTitle")} description={t("links.forbiddenDescription")} />
            </Card>
        );
    }

    const error = failed && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-100 bg-red-50 px-4 py-3 text-sm text-red-700">
            <span>{t("links.loadFailed")}</span>
            <Button size="sm" variant="secondary" onClick={refresh}>{t("links.retry")}</Button>
        </div>
    );
    if (!data) {
        return shell(error || (
            <Card variant="default" padding="lg">
                <div role="status" aria-label={t("common.loading")} className="h-24 rounded-xl bg-gray-100 animate-pulse" />
            </Card>
        ));
    }

    const { scan, report, settings, totals } = data;

    return shell(
        <div className="max-w-5xl space-y-6">
            {error}
            <Card variant="default" padding="md">
                <div className="space-y-2 text-sm text-gray-600" aria-live="polite">
                    {scan && (
                        <div className="flex flex-wrap items-center gap-3 font-medium text-gray-800">
                            <span>{scan.stalled ? t("links.stalled") : scan.status === "queued" ? t("links.queued") : fill(t("links.running"), { done: scan.done, total: Math.max(scan.done, scan.total) })}</span>
                            {scan.stalled && <Button size="sm" variant="secondary" onClick={check} loading={busy === "scan"}>{t("links.resume")}</Button>}
                        </div>
                    )}
                    {report && <p>{fill(t("links.last"), { at: when(report.finishedAt), entries: report.counts.entries, addresses: report.counts.addresses, unchecked: report.counts.unchecked })}</p>}
                    {report && !report.external && <p>{t("links.lastInternal")}</p>}
                    {report?.limited && <p>{t("links.limited")}</p>}
                    <p className="text-gray-500">{t("links.scope")}</p>
                </div>
            </Card>

            <Card variant="default" padding="md">
                <h2 className="mb-4 text-base font-bold text-gray-900">{t("links.settings")}</h2>
                <div className="space-y-5">
                    <Switch label={t("links.external")} help={t("links.externalHelp")} checked={settings.external} disabled={busy === "settings"} onChange={(external) => save({ external })} />
                    <Switch label={t("links.weekly")} help={t("links.weeklyHelp")} checked={settings.weekly} disabled={busy === "settings"} onChange={(weekly) => save({ weekly })} />
                    {settings.weekly && settings.nextRun && <p className="text-sm text-gray-600">{fill(t("links.next"), { at: when(settings.nextRun) })}</p>}
                </div>
            </Card>

            <Card variant="default" padding="none">
                <Tabs<Filter>
                    aria-label={t("links.filter")}
                    value={filter}
                    onChange={(next) => { setFilter(next); setPage(1); }}
                    listClassName="px-2 sm:px-4"
                    tabs={(["broken", "unverified", "ignored"] as const).map((value) => ({ value, label: t(`links.tab.${value}`), badge: totals[value] }))}
                >
                    {filter === "unverified" && data.items.length > 0 && <p className="px-4 pt-4 text-sm text-gray-600 sm:px-6">{t("links.unverifiedHelp")}</p>}
                    {data.items.length === 0 ? (
                        !report && filter !== "ignored"
                            ? <EmptyState icon="fa-link" title={t("links.never")} description={t("links.neverHelp")} />
                            : <EmptyState icon="fa-circle-check" title={t(`links.empty.${filter}`)} />
                    ) : (
                        <ul className="divide-y divide-gray-100">
                            {data.items.map((item) => (
                                <LinkRow key={item.address} item={item} busy={busy === item.address} onIgnore={() => ignore(item)} />
                            ))}
                        </ul>
                    )}
                    <Pagination page={data.page} totalPages={pages} onChange={setPage} />
                </Tabs>
            </Card>
        </div>,
        <Button icon="fa-magnifying-glass" onClick={check} pending={scanning} pendingLabel={t("links.checking")} loading={busy === "scan"}>{t("links.check")}</Button>,
    );
}
