/**
 * Fields and defaults of the Notice, Code, ProgressBars, Countdown and Gallery blocks — ONE source,
 * spread by both registries (lib/verso/coreBlocks.tsx and components/versoConfig.tsx), the same way
 * FormBlock shares its definition. The anti-drift test compares the two registries field by field,
 * so sharing the objects keeps them equal by construction.
 *
 * Labels are the Spanish source strings; the editor translates them through lib/editorI18n.
 */
import React, { useState } from "react";
import MediaPickerModal from "@/components/MediaPickerModal";
import { CSSPropertiesControl } from "@/components/blocks/CSSControls";
import { t as translate, getStoredLanguage } from "@/lib/i18n";
import { trStr } from "@/lib/editorI18n";
import { Button, Input } from "@/components/ui";

const css = {
    type: "custom",
    label: "Estilos CSS",
    render: ({ value, onChange }: any) => <CSSPropertiesControl value={value} onChange={onChange} />,
};

const yesNo = (label: string) => ({
    type: "radio",
    label,
    options: [
        { label: "Sí", value: true },
        { label: "No", value: false },
    ],
});

type InputProps = { value: unknown; onChange: (v: string) => void; id?: string; label?: string };

/** A custom field draws its own label (the inspector frames only the built-in types), in the
 *  inspector's label style so it reads like the fields around it. */
const labelText = (label?: string) => (label ? trStr(label, getStoredLanguage()) : undefined);

function FieldLabel({ id, label }: { id?: string; label?: string }) {
    const text = labelText(label);
    if (!text) return null;
    return (
        <label htmlFor={id} className="block text-xs font-medium text-[var(--ed-on-surface-variant)] mb-1">
            {text}
        </label>
    );
}

/** A media URL: typed, or picked from the library (stores the RELATIVE sourceUrl, not the guid). */
function MediaSrcInput({ value, onChange, id, label }: InputProps) {
    const [open, setOpen] = useState(false);
    const lang = getStoredLanguage();
    return (
        <div className="flex flex-col gap-2">
            <FieldLabel id={id} label={label} />
            <Input
                id={id}
                size="sm"
                aria-label={labelText(label)}
                value={typeof value === "string" ? value : ""}
                onChange={(e) => onChange(e.target.value)}
                placeholder={translate("editor.field.imageUrl", lang)}
            />
            <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>
                {translate("editor.field.selectFromMedia", lang)}
            </Button>
            <MediaPickerModal
                isOpen={open}
                onClose={() => setOpen(false)}
                onSelect={(item: any) => {
                    onChange(item.sourceUrl || item.guid);
                    setOpen(false);
                }}
            />
        </div>
    );
}

/** `YYYY-MM-DDTHH:MM` in the AUTHOR's zone ⇄ the stored absolute instant (ISO with offset). */
export function toLocalInput(iso: unknown): string {
    if (typeof iso !== "string" || !iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fromLocalInput(local: string): string {
    if (!local) return "";
    const d = new Date(local); // a zone-less date-time string parses as the author's local time
    return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

function DateTimeInput({ value, onChange, id, label }: InputProps) {
    return (
        <div>
            <FieldLabel id={id} label={label} />
            <Input
                id={id}
                size="sm"
                type="datetime-local"
                aria-label={labelText(label)}
                value={toLocalInput(value)}
                onChange={(e) => onChange(fromLocalInput(e.target.value))}
            />
        </div>
    );
}

/* ------------------------------------------------------------------ */

export const noticeBlockFields = {
    variant: {
        type: "select",
        label: "Tipo",
        options: [
            { label: "Información", value: "info" },
            { label: "Éxito", value: "success" },
            { label: "Advertencia", value: "warning" },
            { label: "Peligro", value: "danger" },
        ],
    },
    title: { type: "text", label: "Título (opcional)" },
    message: { type: "textarea", label: "Mensaje" },
    showIcon: yesNo("Mostrar icono"),
    css,
};

export const noticeBlockDefaults = {
    variant: "info",
    title: "Aviso",
    message: "Escribe aquí la información que el visitante no debe pasar por alto.",
    showIcon: true,
    css: {},
};

export const codeBlockFields = {
    code: { type: "textarea", label: "Código" },
    language: { type: "text", label: "Lenguaje (etiqueta, p. ej. JavaScript)" },
    wrap: yesNo("Ajustar líneas largas"),
    css,
};

export const codeBlockDefaults = {
    code: 'const saludo = "Hola";\nconsole.log(saludo);',
    language: "JavaScript",
    wrap: false,
    css: {},
};

export const progressBlockFields = {
    items: {
        type: "array",
        label: "Barras",
        getItemSummary: (item: any, index?: number) => item?.label || `${(index ?? 0) + 1}`,
        defaultItemProps: { label: "Habilidad", value: "50" },
        arrayFields: {
            label: { type: "text", label: "Etiqueta" },
            value: { type: "text", label: "Valor (0–100)" },
        },
    },
    showValue: yesNo("Mostrar porcentaje"),
    color: { type: "text", label: "Color de la barra (vacío = tema)" },
    trackColor: { type: "text", label: "Color del fondo de la barra" },
    css,
};

export const progressBlockDefaults = {
    items: [
        { label: "Diseño", value: "90" },
        { label: "Desarrollo", value: "75" },
        { label: "Marketing", value: "60" },
    ],
    showValue: true,
    color: "",
    trackColor: "",
    css: {},
};

export const countdownBlockFields = {
    target: {
        type: "custom",
        label: "Fecha y hora del evento",
        render: ({ value, onChange, id, field }: any) => <DateTimeInput value={value} onChange={onChange} id={id} label={field?.label} />,
    },
    endMessage: { type: "text", label: "Mensaje al terminar (vacío = 0 en todo)" },
    showSeconds: yesNo("Mostrar segundos"),
    css,
};

export const countdownBlockDefaults = {
    target: "",
    endMessage: "",
    showSeconds: true,
    css: {},
};

export const galleryBlockFields = {
    images: {
        type: "array",
        label: "Imágenes",
        getItemSummary: (item: any, index?: number) => item?.alt || item?.caption || `${(index ?? 0) + 1}`,
        defaultItemProps: { src: "/placeholder-image.svg", alt: "", caption: "" },
        arrayFields: {
            src: {
                type: "custom",
                label: "Imagen",
                render: ({ value, onChange, id, field }: any) => <MediaSrcInput value={value} onChange={onChange} id={id} label={field?.label} />,
            },
            alt: { type: "text", label: "Texto alternativo (SEO / accesibilidad)" },
            caption: { type: "text", label: "Pie de foto" },
        },
    },
    columns: {
        type: "select",
        label: "Columnas",
        options: ["1", "2", "3", "4", "5", "6"].map((n) => ({ label: n, value: n })),
    },
    ratio: {
        type: "select",
        label: "Proporción",
        options: [
            { label: "Original", value: "" },
            { label: "Cuadrada", value: "1/1" },
            { label: "4:3", value: "4/3" },
            { label: "16:9", value: "16/9" },
            { label: "3:4 (vertical)", value: "3/4" },
        ],
    },
    gap: { type: "text", label: "Separación (px, p. ej. 12)" },
    radius: { type: "text", label: "Redondeo (px, p. ej. 16)" },
    css,
};

export const galleryBlockDefaults = {
    images: [
        { src: "/placeholder-image.svg", alt: "", caption: "" },
        { src: "/placeholder-image.svg", alt: "", caption: "" },
        { src: "/placeholder-image.svg", alt: "", caption: "" },
    ],
    columns: "3",
    ratio: "1/1",
    gap: "",
    radius: "",
    css: {},
};
