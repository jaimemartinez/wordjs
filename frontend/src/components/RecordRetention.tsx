"use client";

/**
 * How long a table that visitors or receivers feed is kept (backend core/record-retention): form submissions
 * on Admin → Forms, webhook deliveries on Admin → Webhooks. One select that saves on change, as the audit
 * log's retention does. Keeping LESS deletes records at the next daily clean-up, so it asks first.
 */
import React, { useEffect, useState } from "react";
import { settingsApi } from "@/lib/api";
import { Card, Select } from "@/components/ui";
import { useModal } from "@/contexts/ModalContext";
import { useToast } from "@/contexts/ToastContext";
import { useI18n } from "@/contexts/I18nContext";
import { registerTranslations } from "@/lib/i18n";
import { retentionShortens } from "@/app/admin/audit/AuditSettingsPanel";

registerTranslations({
    es: {
        "retention.forms.label": "Conservar los envíos durante",
        "retention.forms.help": "Los envíos más antiguos se borran solos una vez al día.",
        "retention.webhooks.label": "Conservar las entregas durante",
        "retention.webhooks.help": "Las entregas terminadas más antiguas se borran solas una vez al día. Las pendientes no se tocan.",
        "retention.days": "{count} días",
        "retention.y1": "1 año",
        "retention.y2": "2 años",
        "retention.y5": "5 años",
        "retention.forever": "Para siempre",
        "retention.confirmTitle": "Conservar menos tiempo",
        "retention.confirm": "Los registros más antiguos que el nuevo periodo ({label}) se borrarán en la próxima limpieza diaria. No se pueden recuperar.",
        "retention.confirmButton": "Conservar menos",
        "retention.saved": "Periodo de conservación guardado",
        "retention.failed": "No se pudo guardar el periodo de conservación",
    },
    en: {
        "retention.forms.label": "Keep submissions for",
        "retention.forms.help": "Older submissions are deleted automatically once a day.",
        "retention.webhooks.label": "Keep deliveries for",
        "retention.webhooks.help": "Older finished deliveries are deleted automatically once a day. Pending ones are not touched.",
        "retention.days": "{count} days",
        "retention.y1": "1 year",
        "retention.y2": "2 years",
        "retention.y5": "5 years",
        "retention.forever": "Forever",
        "retention.confirmTitle": "Keep less time",
        "retention.confirm": "Records older than the new period ({label}) will be deleted at the next daily clean-up. They cannot be recovered.",
        "retention.confirmButton": "Keep less",
        "retention.saved": "Retention period saved",
        "retention.failed": "Could not save the retention period",
    },
    pt: {
        "retention.forms.label": "Manter os envios por",
        "retention.forms.help": "Os envios mais antigos são excluídos automaticamente uma vez por dia.",
        "retention.webhooks.label": "Manter as entregas por",
        "retention.webhooks.help": "As entregas concluídas mais antigas são excluídas automaticamente uma vez por dia. As pendentes não são afetadas.",
        "retention.days": "{count} dias",
        "retention.y1": "1 ano",
        "retention.y2": "2 anos",
        "retention.y5": "5 anos",
        "retention.forever": "Para sempre",
        "retention.confirmTitle": "Manter por menos tempo",
        "retention.confirm": "Os registros mais antigos que o novo período ({label}) serão excluídos na próxima limpeza diária. Não é possível recuperá-los.",
        "retention.confirmButton": "Manter menos",
        "retention.saved": "Período de retenção salvo",
        "retention.failed": "Não foi possível salvar o período de retenção",
    },
});

/** The setting behind each table, its default (the backend's) and the periods offered, in days (0 = for ever). */
export const RECORD_RETENTION = {
    forms: { key: "forms_retention_days", fallback: 730, choices: [30, 90, 180, 365, 730, 1825, 0] },
    webhooks: { key: "webhook_deliveries_retention_days", fallback: 30, choices: [7, 30, 90, 180, 365, 0] },
} as const;

/** The stored value in days; unset or unreadable is the default the clean-up uses. */
export function retentionValue(raw: unknown, fallback: number): number {
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    return /^\d+$/.test(text) ? Number(text) : fallback;
}

export function retentionLabel(days: number, t: (key: string) => string): string {
    const named: Record<number, string> = { 0: "retention.forever", 365: "retention.y1", 730: "retention.y2", 1825: "retention.y5" };
    return named[days] ? t(named[days]) : t("retention.days").replace("{count}", String(days));
}

/** The offered periods, plus the stored one when it is another (set through the API), "for ever" last. */
export function retentionOptions(choices: readonly number[], current: number): number[] {
    return [...new Set([...choices, current])].sort((a, b) => (a || Infinity) - (b || Infinity));
}

export default function RecordRetention({ table }: { table: keyof typeof RECORD_RETENTION }) {
    const { key, fallback, choices } = RECORD_RETENTION[table];
    const { t } = useI18n();
    const { confirm } = useModal();
    const { addToast } = useToast();
    const [days, setDays] = useState<number | null>(null);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let alive = true;
        settingsApi.getAll()
            .then((all) => { if (alive) setDays(retentionValue(all?.[key], fallback)); })
            .catch(() => { /* not an administrator: no control */ });
        return () => { alive = false; };
    }, [key, fallback]);

    if (days === null) return null;

    const change = async (value: string) => {
        const next = Number(value);
        if (next === days) return;
        if (retentionShortens(days, next)) {
            const message = t("retention.confirm").replace("{label}", retentionLabel(next, t));
            if (!(await confirm(message, t("retention.confirmTitle"), true, { confirmText: t("retention.confirmButton") }))) return;
        }
        setSaving(true);
        try {
            await settingsApi.update({ [key]: String(next) });
            setDays(next);
            addToast(t("retention.saved"), "success");
        } catch (e: unknown) {
            addToast((e instanceof Error && e.message) || t("retention.failed"), "error");
        } finally {
            setSaving(false);
        }
    };

    return (
        <Card variant="default" padding="lg" className="mt-8">
            <div className="max-w-xs" data-testid={`retention-${table}`}>
                <Select
                    label={t(`retention.${table}.label`)}
                    help={t(`retention.${table}.help`)}
                    value={String(days)}
                    onChange={change}
                    disabled={saving}
                    options={retentionOptions(choices, days).map((d) => ({ value: String(d), label: retentionLabel(d, t) }))}
                />
            </div>
        </Card>
    );
}
