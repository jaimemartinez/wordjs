"use client";

import { useState } from "react";
import { useI18n } from "@/contexts/I18nContext";
import { useToast } from "@/contexts/ToastContext";
import { Button, Card, Input, Select } from "@/components/ui";
import { redirectError, redirectsApi, type Redirect, type RedirectInput, type RedirectMatch } from "@/lib/redirectsApi";

/** Add a redirect (optionally with the old address filled in), or change one. */
export default function RedirectForm({ editing, source: initialSource = "", onSaved, onCancel }: {
    editing?: Redirect;
    source?: string;
    onSaved: () => void;
    onCancel: () => void;
}) {
    const { t } = useI18n();
    const { addToast } = useToast();
    const [source, setSource] = useState(editing?.source ?? initialSource);
    const [target, setTarget] = useState(editing?.target ?? "");
    const [status, setStatus] = useState(String(editing?.status ?? 301));
    const [match, setMatch] = useState<RedirectMatch>(editing?.match ?? "exact");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<{ field: "source" | "target"; text: string } | null>(null);

    const save = async (e: React.FormEvent) => {
        e.preventDefault();
        setError(null);
        setSaving(true);
        try {
            const input: Partial<RedirectInput> = { source: source.trim(), status: Number(status), match };
            // An automatic redirect whose entry is not public has no address to show: left empty, it keeps its entry.
            if (!editing || editing.target !== null || target.trim()) input.target = target.trim();
            if (editing) await redirectsApi.update(editing.id, input);
            else await redirectsApi.create(input as RedirectInput);
            addToast(t("redirects.saved"), "success");
            onSaved();
        } catch (err) {
            const code = String((err as { code?: string })?.code || "");
            const text = redirectError(t, err);
            if (code.startsWith("redirect_source") || code === "redirect_duplicate") setError({ field: "source", text });
            else if (code.startsWith("redirect_")) setError({ field: "target", text });
            else addToast(text, "error");
        } finally {
            setSaving(false);
        }
    };

    return (
        <Card variant="default" padding="lg" className="mb-6">
            <h2 className="text-lg font-bold text-gray-900 mb-5">{t(editing ? "redirects.edit" : "redirects.add")}</h2>
            <form onSubmit={save} className="space-y-5">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                    <Input size="md" label={t("redirects.source")} help={t("redirects.sourceHelp")} error={error?.field === "source" ? error.text : undefined}
                        value={source} onChange={(e) => setSource(e.target.value)} placeholder="/old-page" required autoFocus={!initialSource} autoCapitalize="none" spellCheck={false} />
                    <Input size="md" label={t("redirects.target")} help={t("redirects.targetHelp")} error={error?.field === "target" ? error.text : undefined}
                        value={target} onChange={(e) => setTarget(e.target.value)} placeholder="/new-page" required={!editing || editing.target !== null} autoFocus={!!initialSource} autoCapitalize="none" spellCheck={false} />
                    <Select label={t("redirects.type")} help={t("redirects.typeHelp")} value={status} onChange={setStatus} options={[
                        { value: "301", label: t("redirects.permanent") },
                        { value: "302", label: t("redirects.temporary") },
                    ]} />
                    <Select label={t("redirects.match")} help={t("redirects.matchHelp")} value={match} onChange={(v) => setMatch(v as RedirectMatch)} options={[
                        { value: "exact", label: t("redirects.matchExact") },
                        { value: "prefix", label: t("redirects.matchPrefix") },
                    ]} />
                </div>
                <div className="flex flex-wrap gap-3">
                    <Button type="submit" icon="fa-check" loading={saving}>{t("redirects.save")}</Button>
                    <Button type="button" variant="secondary" onClick={onCancel}>{t("common.cancel")}</Button>
                </div>
            </form>
        </Card>
    );
}
