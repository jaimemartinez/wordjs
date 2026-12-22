"use client";

import { useEffect, useState } from "react";
import { PageHeader, Card, Button, Input, Select, TimePicker, DataTable, EmptyState } from "@/components/ui";
import { backupsApi, settingsApi, BackupFile } from "@/lib/api";
import { format } from "date-fns";
import { useModal } from "@/contexts/ModalContext";
import { useToast } from "@/contexts/ToastContext";
import { useI18n } from "@/contexts/I18nContext";
import { useMfaStepUp, MfaStepUpFields } from "@/components/MfaStepUp";

export default function BackupsPage() {
    const { t } = useI18n();
    const [backups, setBackups] = useState<BackupFile[]>([]);
    const [loading, setLoading] = useState(true);
    const [creating, setCreating] = useState(false);

    // Scheduler State
    const [schedule, setSchedule] = useState("daily");
    const [scheduleTime, setScheduleTime] = useState("00:00");
    const [scheduleDay, setScheduleDay] = useState("1"); // Default Monday
    // How many backups are kept (the oldest beyond it are removed after each new one; 0 keeps all).
    const [retention, setRetention] = useState("7");

    // Track original state for "dirty" check
    const [originalSettings, setOriginalSettings] = useState({
        schedule: "daily",
        time: "00:00",
        day: "1",
        retention: "7"
    });

    const [savingSchedule, setSavingSchedule] = useState(false);

    // removing local restoring state as useModal handles it
    const [error, setError] = useState<string | null>(null);
    // The backup a restore just put back. The page stays on it instead of reloading: a reload threw the
    // success toast away before anyone read it, and the admin was never told the service must restart.
    const [restored, setRestored] = useState<string | null>(null);
    const [restoring, setRestoring] = useState(false);
    // A restore takes the administrator's password: the file waiting for it, while the fields are on screen.
    const [awaitingProof, setAwaitingProof] = useState<string | null>(null);
    const stepUp = useMfaStepUp();
    // The restore was followed by an automatic restart (nothing for the administrator to do).
    const [restartedAuto, setRestartedAuto] = useState(false);

    const { confirm } = useModal();
    const { addToast } = useToast();

    const fetchBackups = async () => {
        try {
            const data = await backupsApi.list();
            setBackups(data);
            setError(null);
        } catch (err: any) {
            setError(err.message);
            addToast(t('backups.toast.loadFailed'), "error");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        fetchBackups();
        fetchSchedule();
    }, []);

    const fetchSchedule = async () => {
        try {
            const settings = await settingsApi.getAll();
            const newSettings = {
                schedule: settings.backup_schedule || "daily",
                time: settings.backup_time || "00:00",
                day: settings.backup_day ? settings.backup_day.toString() : "1",
                retention: settings.backup_retention !== undefined && settings.backup_retention !== null && settings.backup_retention !== "" ? String(settings.backup_retention) : "7"
            };

            setSchedule(newSettings.schedule);
            setScheduleTime(newSettings.time);
            setScheduleDay(newSettings.day);
            setRetention(newSettings.retention);
            setOriginalSettings(newSettings);
        } catch (e) {
            console.error("Failed to load backup schedule", e);
        }
    };

    const hasChanges =
        schedule !== originalSettings.schedule ||
        scheduleTime !== originalSettings.time ||
        scheduleDay !== originalSettings.day ||
        retention !== originalSettings.retention;

    const handleSaveChanges = async () => {
        setSavingSchedule(true);
        try {
            await settingsApi.update({
                backup_schedule: schedule,
                backup_time: scheduleTime,
                backup_day: scheduleDay,
                backup_retention: retention.trim()
            });

            setOriginalSettings({
                schedule,
                time: scheduleTime,
                day: scheduleDay,
                retention: retention.trim()
            });

            addToast(t('backups.toast.scheduleSaved'), "success");
        } catch (err: any) {
            addToast(t('backups.toast.scheduleSaveFailed') + err.message, "error");
        } finally {
            setSavingSchedule(false);
        }
    };

    const handleCreate = async () => {
        setCreating(true);
        try {
            await backupsApi.create();
            addToast(t('backups.toast.created'), "success");
            await fetchBackups();
        } catch (err: any) {
            setError(err.message);
            addToast(err.message || t('backups.toast.createFailed'), "error");
        } finally {
            setCreating(false);
        }
    };

    const handleDelete = async (filename: string) => {
        const confirmed = await confirm(
            t('backups.delete.confirm'),
            t('backups.delete.title'),
            true // isDanger
        );

        if (!confirmed) return;

        try {
            await backupsApi.delete(filename);
            setBackups(backups.filter(b => b.filename !== filename));
            addToast(t('backups.toast.deleted'), "success");
        } catch (err: any) {
            addToast(err.message || t('backups.toast.deleteFailed'), "error");
        }
    };

    const handleRestore = async (filename: string) => {
        const confirmed = await confirm(
            t('backups.restore.confirm').replace('{filename}', filename),
            t('backups.restore.title'),
            true // isDanger
        );

        if (!confirmed) return;
        await runRestore(filename);
    };

    const runRestore = async (filename: string) => {
        setRestored(null);
        setRestoring(true);
        try {
            const r = await backupsApi.restore(filename, stepUp.payload());
            stepUp.reset();
            setAwaitingProof(null);
            addToast(t('backups.toast.restored'), "success");
            setRestored(filename);
            // The backend restarts itself to load the restored plugins, themes and settings (backend
            // core/restart): wait for it to answer again, then reload.
            if (r.restart && r.restart !== "manual") {
                setRestartedAuto(true);
                await new Promise((res) => setTimeout(res, 4000));
                for (let i = 0; i < 120; i++) {
                    try { await backupsApi.list(); break; } catch { await new Promise((res) => setTimeout(res, 1000)); }
                }
                window.location.reload();
            }
        } catch (err: any) {
            if (stepUp.absorb(err)) { setAwaitingProof(filename); return; }
            addToast(t('backups.toast.restoreFailed') + err.message, "error");
        } finally {
            setRestoring(false);
        }
    };

    const formatSize = (bytes: number) => {
        if (bytes === 0) return '0 Bytes';
        const k = 1024;
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    };

    return (
        <div className="px-4 py-6 sm:p-8 md:p-12 h-full bg-gray-50/50 overflow-auto">
            <PageHeader
                title={t('backups.title')}
                subtitle={t('backups.subtitle')}
                icon="fa-box-archive"
            />
            {/* What a backup holds, so nobody counts on it to rebuild what it does not hold (QA X1R-03). */}
            <p className="mb-6 max-w-3xl text-sm text-gray-500" data-testid="backup-scope">{t('backups.scope')}</p>

            {restoring && (
                <div role="status" className="mb-6 p-4 bg-blue-50 text-blue-700 rounded-xl border border-blue-100 flex items-center gap-3">
                    <i className="fa-solid fa-spinner fa-spin" aria-hidden="true"></i>
                    {t('backups.restoring')}
                </div>
            )}

            {awaitingProof && (
                <div className="mb-6 max-w-md space-y-3" data-testid="backup-restore-proof">
                    <MfaStepUpFields stepUp={stepUp} />
                    <Button variant="danger" onClick={() => runRestore(awaitingProof)} pending={restoring}>{t('backups.action.restore')}</Button>
                </div>
            )}

            {restored && (
                <div role="alert" data-testid="backup-restored" className="mb-6 p-5 bg-emerald-50 text-emerald-800 rounded-xl border border-emerald-200 flex flex-col sm:flex-row sm:items-start gap-4">
                    <i className="fa-solid fa-circle-check text-xl text-emerald-500 mt-0.5" aria-hidden="true"></i>
                    <div className="flex-1 min-w-0">
                        <p className="font-bold">{t('backups.restored.title')}</p>
                        <p className="text-sm mt-1 break-words">{(restartedAuto ? t('backups.restored.bodyAuto') : t('backups.restored.body')).replace('{filename}', restored)}</p>
                    </div>
                    <Button onClick={() => window.location.reload()} variant="secondary" className="shrink-0">
                        <i className="fa-solid fa-rotate-right mr-2" aria-hidden="true"></i>{t('backups.restored.reload')}
                    </Button>
                </div>
            )}

            {error && (
                <div className="mb-6 p-4 bg-red-50 text-red-600 rounded-xl border border-red-100 flex items-center gap-3">
                    <i className="fa-solid fa-triangle-exclamation"></i>
                    {error}
                </div>
            )}

            <div className="flex justify-end mb-6">
                <Button
                    onClick={handleCreate}
                    disabled={creating || restoring}
                    className="bg-blue-600 hover:bg-blue-700 text-white"
                >
                    {creating ? (
                        <><i className="fa-solid fa-spinner fa-spin mr-2"></i> {t('backups.creating')}</>
                    ) : (
                        <><i className="fa-solid fa-plus mr-2"></i> {t('backups.create')}</>
                    )}
                </Button>
            </div>

            {/* Scheduler Card */}
            <Card className="rounded-3xl md:rounded-[40px] border-none shadow-sm mb-8 p-5 sm:p-8" overflow="visible">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
                    <div>
                        <h3 className="text-xl font-bold text-gray-800 mb-2">
                            <i className="fa-solid fa-calendar-days text-blue-500 mr-3"></i>
                            {t('backups.schedule.title')}
                        </h3>
                        <p className="text-gray-500">
                            {t('backups.schedule.description')}
                        </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-4">
                        <div className="flex flex-wrap items-center gap-4 bg-gray-50 p-2 rounded-2xl border border-gray-100">
                            <div className="w-56">
                                <Select
                                    value={schedule}
                                    onChange={setSchedule}
                                    options={[
                                        { value: "off", label: t('backups.frequency.off') },
                                        { value: "hourly", label: t('backups.frequency.hourly') },
                                        { value: "twicedaily", label: t('backups.frequency.twicedaily') },
                                        { value: "daily", label: t('backups.frequency.daily') },
                                        { value: "weekly", label: t('backups.frequency.weekly') }
                                    ]}
                                />
                            </div>

                            {/* Day Picker for Weekly */}
                            {schedule === 'weekly' && (
                                <div className="w-40 animate-in fade-in slide-in-from-left-2 duration-300">
                                    <Select
                                        value={scheduleDay}
                                        onChange={setScheduleDay}
                                        options={[
                                            { value: "1", label: t('backups.day.monday') },
                                            { value: "2", label: t('backups.day.tuesday') },
                                            { value: "3", label: t('backups.day.wednesday') },
                                            { value: "4", label: t('backups.day.thursday') },
                                            { value: "5", label: t('backups.day.friday') },
                                            { value: "6", label: t('backups.day.saturday') },
                                            { value: "0", label: t('backups.day.sunday') }
                                        ]}
                                    />
                                </div>
                            )}

                            {/* How many backups to keep */}
                            <Input
                                type="number"
                                size="sm"
                                min={0}
                                max={365}
                                inputMode="numeric"
                                label={t('backups.retention.label')}
                                help={t('backups.retention.help')}
                                value={retention}
                                onChange={(e) => setRetention(e.target.value)}
                                containerClassName="max-w-xs"
                                className="w-24"
                                data-testid="backup-retention"
                            />

                            {/* Time Picker for Daily/Weekly */}
                            {(schedule === 'daily' || schedule === 'weekly') && (
                                <div className="animate-in fade-in slide-in-from-left-2 duration-300">
                                    <TimePicker
                                        value={scheduleTime}
                                        onChange={setScheduleTime}
                                    />
                                </div>
                            )}
                        </div>

                        {/* Save Button */}
                        {hasChanges && (
                            <div className="animate-in fade-in slide-in-from-left-2 duration-300">
                                <Button
                                    onClick={handleSaveChanges}
                                    disabled={savingSchedule}
                                    className="bg-blue-600 hover:bg-blue-700 text-white shadow-lg"
                                >
                                    {savingSchedule ? (
                                        <i className="fa-solid fa-spinner fa-spin"></i>
                                    ) : (
                                        <>{t('backups.save')} <i className="fa-solid fa-check ml-2"></i></>
                                    )}
                                </Button>
                            </div>
                        )}
                    </div>
                </div>
            </Card>

            <Card className="rounded-3xl md:rounded-[40px] border-none shadow-sm" padding="none">
                {loading ? (
                    <div className="p-12 text-center text-gray-500" role="status">
                        <i className="fa-solid fa-spinner fa-spin text-2xl mb-3" aria-hidden="true"></i>
                        <p>{t('backups.loading')}</p>
                    </div>
                ) : backups.length === 0 ? (
                    <EmptyState
                        icon="fa-box-open"
                        title={t('backups.empty.title')}
                        description={t('backups.empty.description')}
                    />
                ) : (
                    <DataTable
                        rows={backups}
                        rowKey={(b) => b.filename}
                        caption={t('backups.title')}
                        rowLabel={(b) => b.filename}
                        actionsLabel={t('backups.column.actions')}
                        columns={[
                            {
                                key: "filename",
                                header: t('backups.column.filename'),
                                primary: true,
                                cell: (backup) => (
                                    <div className="flex items-center gap-3 font-medium text-gray-700">
                                        <div className="w-10 h-10 shrink-0 rounded-xl bg-blue-50 text-blue-500 flex items-center justify-center" aria-hidden="true">
                                            <i className="fa-solid fa-file-zipper"></i>
                                        </div>
                                        <span className="break-all min-w-0">{backup.filename}</span>
                                    </div>
                                ),
                            },
                            { key: "date", header: t('backups.column.date'), cell: (backup) => <span className="text-gray-500 text-sm">{format(new Date(backup.date), "PPP p")}</span> },
                            { key: "size", header: t('backups.column.size'), cell: (backup) => <span className="text-gray-500 text-sm font-mono">{formatSize(backup.size)}</span> },
                        ]}
                        actions={(backup) => [
                            { key: "download", label: t('backups.action.download'), icon: "fa-download", onClick: () => backupsApi.download(backup.filename), tone: "primary" },
                            { key: "restore", label: t('backups.action.restore'), icon: "fa-clock-rotate-left", onClick: () => handleRestore(backup.filename), disabled: restoring, tone: "warning" },
                            { key: "delete", label: t('backups.action.delete'), icon: "fa-trash", onClick: () => handleDelete(backup.filename), tone: "danger" },
                        ]}
                    />
                )}
            </Card>
        </div>
    );
}
