"use client";

import { useState } from "react";
import { useI18n } from "@/contexts/I18nContext";
import { useToast } from "@/contexts/ToastContext";
import { Button, Card, DataTable } from "@/components/ui";
import { plural } from "@/lib/i18n";
import { redirectError, redirectsApi, refusalText, type RedirectImportResult } from "@/lib/redirectsApi";

/** What an import would do, before it does it: how many rows go in, and each refused one with its reason. */
export default function ImportPreview({ csv, preview, onDone, onCancel }: {
    csv: string;
    preview: RedirectImportResult;
    onDone: () => void;
    onCancel: () => void;
}) {
    const { t } = useI18n();
    const { addToast } = useToast();
    const count = (key: string, n: number) => plural(t, key, n).replace("{count}", String(n));
    const [running, setRunning] = useState(false);

    const run = async () => {
        setRunning(true);
        try {
            const done = await redirectsApi.import(csv, false);
            addToast(count("redirects.imported", done.accepted), "success");
            onDone();
        } catch (err) {
            addToast(redirectError(t, err), "error");
            setRunning(false);
        }
    };

    return (
        <Card variant="default" padding="lg" className="mb-6">
            <h2 className="text-lg font-bold text-gray-900 mb-2">{t("redirects.importTitle")}</h2>
            <p className="text-sm text-gray-600 mb-5" role="status">
                {count("redirects.importAccepted", preview.accepted)} {preview.refusedCount > 0 && count("redirects.importRefused", preview.refusedCount)}
            </p>
            {preview.refused.length > 0 && (
                <div className="mb-5 max-h-96 overflow-auto rounded-2xl border border-gray-100">
                    <DataTable
                        caption={t("redirects.importRefusedCaption")}
                        rows={preview.refused}
                        rowKey={(r) => r.line}
                        density="compact"
                        columns={[
                            { key: "source", header: t("redirects.source"), primary: true, cell: (r) => <span className="break-all">{r.source || "—"}</span> },
                            { key: "line", header: t("redirects.importLine"), cell: (r) => r.line },
                            { key: "reason", header: t("redirects.importReason"), headerClassName: "min-w-80", cell: (r) => refusalText(t, r.code, r.code) },
                        ]}
                    />
                </div>
            )}
            {preview.refusedCount > preview.refused.length && <p className="text-sm text-gray-600 mb-5">{t("redirects.importMore").replace("{count}", String(preview.refused.length))}</p>}
            <div className="flex flex-wrap gap-3">
                <Button icon="fa-file-import" onClick={run} loading={running} disabled={preview.accepted === 0}>{t("redirects.importRun")}</Button>
                <Button variant="secondary" onClick={onCancel}>{t("common.cancel")}</Button>
            </div>
        </Card>
    );
}
