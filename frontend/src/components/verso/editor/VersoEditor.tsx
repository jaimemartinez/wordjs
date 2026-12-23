"use client";
/**
 * VersoEditor — wrapper de chrome del motor Verso (F3, el encargo núcleo).
 *
 * PIEL: réplica del editor actual según documentation/verso/wrapper-blueprint.md — mismas clases,
 * mismos tokens --ed-* (única fuente: editor-theme.css, importada aquí igual que en el PuckEditor legacy (retirado) —
 * jamás redeclarados), mismos glifos del subset Material Symbols (todos los usados aquí están en
 * la lista de 161 del blueprint §c), mismos strings ES fuente (trStr → es/en/pt sin tocar el
 * diccionario salvo los 6 placeholders nuevos, añadidos a editorI18n con su tripleta).
 *
 * MOTOR: createEditor + registry de bloques core (registerCoreBlocks) + FrameController (iframe
 * /admin/canvas-frame + portal) + EditorRenderer + OverlayLayer + DnDDriver — el mismo conjunto
 * verificado en el Verso Lab; el chrome solo emite comandos, nunca muta el documento.
 *
 * CONTRATOS DUROS de esta ola:
 *  - localStorage `verso_show_sidebar` / `verso_show_properties` para el plegado de paneles (leídos
 *    al montar ANTES de persistir; los sheets móviles son estado aparte y no los contaminan).
 *  - Autosave por lib/autosavePolicy.ts (pisos 8000/30000, flag {autosave:true}, ok===false no
 *    estampa) y guardado manual con toast solo en éxito — cableado en saveFlow.ts (testeado).
 *  - El padre lee el documento vivo vía `handleRef` (EditorHandle.getData(), sin mirrors).
 *
 * COMPLETO EN OLAS ANTERIORES (F3 ola 3): CommandPalette ⌘K real (VersoCommandPalette +
 * paletteActions), clipboard de bloques Ctrl+C/V y de estilos (blockClipboard — claves/forma
 * compartidas con el legacy), patrones (PatternsPanel en el rail + quick-picks, W19/W27).
 *
 * COMPLETO EN ESTA OLA (F3 ola 4 — superficies restantes):
 *  - Plantilla del tema en el canvas (W30): VersoThemeTemplate envuelve EditorRenderer — misma
 *    cadena de candidatos fail-closed que el resolver público; el dropdown _wjs_template del
 *    panel root re-envuelve EN VIVO (lee el root del store, no un prop).
 *  - Recursos (W22): MediaPickerModal reutilizado — elegir inserta un bloque Image al final con
 *    sourceUrl RELATIVO (nunca guid); renderExternalPicker de los campos `external` cableado al
 *    mismo modal con rememberPickedMedia (derivación de srcSet como el legacy).
 *  - Historial (W23): RevisionsSidebar reutilizado (agnóstico del motor); restaurar =
 *    revisionsApi.restore + reload, la semántica exacta del legacy.
 *  - Notas (W24): ReviewComments reutilizado (solo depende de postsApi + POST /posts/:id/meta —
 *    el contrato anti-race de una sola clave, jamás el PUT general).
 *  - Presencia (W09): módulo editor/presence.ts (no inline — crítica del blueprint) + chip ámbar.
 *  - A11y (W20/W25): drawer 340px con A11yPanel compartido sobre runVersoA11yAudit
 *    (editor/a11y.ts — las 7 reglas compartidas re-apuntadas a data-wjs-block-id; el click
 *    selecciona con handle.select, sin zona compuesta).
 *  - Guías (W06/W56): canvasGuides compartido parametrizado por atributo — botón del header
 *    ACTIVO, contornos + overlay de medidas del bloque seleccionado repintado en scroll/resize.
 *
 * COMPLETO EN F3 ola 5: símbolos (W35) — fila "Guardar bloque como símbolo" de la paleta ⌘K
 * (saveSelectedAsSymbol en paletteActions.ts, testeado) + miniaturas EN VIVO de patrones (W27,
 * RenderSubtree escalado en PatternsPanel). El cotejo pantalla-a-pantalla queda para el gate de
 * navegador del orquestador.
 */
import { DateTimePicker } from "@/components/ui/DatePicker";
import "@/components/editor-theme.css";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import MSym from "@/components/editor/MSym";
import ModernSelect from "@/components/ModernSelect";
import MediaPickerModal from "@/components/MediaPickerModal";
import RevisionsSidebar from "@/components/RevisionsSidebar";
import ReviewComments from "@/components/editor/ReviewComments";
import { A11yPanel, type A11yIssue } from "@/components/editor/A11yAudit";
import { setOutlineMode, showSpacingOverlay } from "@/components/editor/canvasGuides";
import { useI18n } from "@/contexts/I18nContext";
import { useModal } from "@/contexts/ModalContext";
import { trStr } from "@/lib/editorI18n";
import { replayAnimations } from "@/components/blocks/AnimationField";
import { revisionsApi, type MediaItem, type Revision } from "@/lib/api";
import { imageMediaPropsForItem, rememberPickedMedia } from "@/lib/imageSrcset";
import type { TemplateKind } from "@/lib/templateData";
import {
    computeAutosaveWaitMs,
    shouldRunAutosave,
} from "@/lib/autosavePolicy";
import { createEditor, type EditorHandle } from "@/lib/verso/store";
import {
    createBlockRegistry,
    makeRichTextResolver,
    makeSlotResolver,
    type BlockRegistry,
    type VersoField,
} from "@/lib/verso/registry";
import { useVersoCollab } from "@/lib/verso/collab";
import { isCollabEnabled } from "@/lib/verso/collab/flag";
import { withRecordSeed } from "@/lib/verso/recordSeed";
import { registerCoreBlocks } from "@/lib/verso/coreBlocks";
import { registerStaticPluginBlocks, useVersoPluginBlocks } from "@/lib/verso/pluginBlocks";
import { useRegistryVersion } from "@/lib/verso/useRegistryVersion";
import { ROOT_ID, ROOT_SLOT, type VersoData, type VersoEditorState, type VersoItem } from "@/lib/verso/types";
import EditorRenderer from "../render/EditorRenderer";
import { useStoreSlice, type VersoComponentMap } from "../render/context";
import { nodeKeyFromTarget } from "../render/nodeKey";
import FrameController from "../canvas/FrameController";
import VersoThemeTemplate from "../canvas/VersoThemeTemplate";
import CanvasPublicShell from "@/components/verso/canvas/CanvasPublicShell";
import { useAreaSize } from "../canvas/ViewportControls";
import { DEVICE_WIDTHS, type DeviceKind } from "../canvas/viewport";
import { GeometryStore } from "../overlay/GeometryStore";
import OverlayLayer from "../overlay/OverlayLayer";
import DnDDriver from "../dnd/DnDDriver";
import { editSelectedInline } from "../overlay/actionBarCommands";
import type { RenderExternalPicker } from "../fields/VersoFieldControl";
import { VersoPanelHandleContext } from "../fields/versoPanelHandleContext";
import { runVersoA11yAudit, VERSO_BLOCK_ATTR } from "./a11y";
import { startPresenceHeartbeat, type PresenceEditor } from "./presence";
import CollabPresence from "./CollabPresence";
import { remoteSelections } from "./collabModel";
import EditorHotkeys from "./EditorHotkeys";
import { pickInsertZone } from "./insertZone";
import ShortcutsDialog from "./ShortcutsDialog";
import FindReplaceDialog from "./FindReplaceDialog";
import SaveStateChip from "./SaveStateChip";
import { settledPrimaryLabel } from "./saveChipModel";
import { localizedDefaults, newBlockProps } from "@/lib/verso/defaultContent";
import BlockPalette from "./BlockPalette";
import OutlineTree from "./OutlineTree";
import PropertiesPanel from "./PropertiesPanel";
import IxDock from "./IxDock";
import PatternsPanel from "./PatternsPanel";
import VersoCommandPalette from "./VersoCommandPalette";
import { buildVersoPaletteActions, importDataIntoHandle, saveSelectedAsSymbol } from "./paletteActions";
import { symbolsApi } from "@/lib/symbols";
import { PATTERNS, insertVersoPattern } from "./patterns";
import { runBackgroundSave, runManualSave, type OnSave } from "./saveFlow";
import { toLocalInputValue, shouldShowPostDateField, SCHEDULED_STATUS } from "@/lib/editorSchedule";
import { previewHref } from "@/lib/previewHref";

export interface VersoEditorProps {
    /** Documento inicial (la forma persistida `_puck_data`). Se lee UNA vez al montar. */
    initialData?: VersoData;
    /** Una llamada por transacción confirmada / undo / redo, con el doc serializado. */
    onChange: (data: VersoData) => void;
    status?: string;
    onStatusChange?: (status: string) => void;
    /**
     * Fecha del registro (`post_date`), como valor de `<input type="datetime-local">`.
     * Pasar onScheduleDateChange añade la opción "Programada" al selector de estado y muestra el
     * input; el HOST arma el payload (status 'publish' + date ISO — ver
     * lib/editorSchedule.buildStatusPatch) y decide el valor por defecto al cambiar a 'future'.
     *
     * El input ya NO se esconde fuera de 'future': se enseña siempre que el host haya sembrado una
     * fecha (shouldShowPostDateField). Un host que la siembre debe además hacer viajar la edición
     * —`buildStatusPatch(..., { dateEdited })`—, o el control mentiría; el editor de PÁGINAS aún
     * siembra sólo en 'future', y por eso allí sigue apareciendo sólo al programar.
     */
    scheduleDate?: string;
    onScheduleDateChange?: (value: string) => void;
    saving?: boolean;
    hasChanges?: boolean;
    /** Contrato onSave del wrapper actual: false = bloqueado/fallido (sin stamp/toast). */
    onSave?: OnSave;
    onCancel?: () => void;
    pageId?: number;
    /**
     * ¿Tiene el registro un documento de editor PERSISTIDO (`_puck_data`)? Default `true`.
     *
     * La sala colaborativa siembra su `base` con el `_puck_data` guardado, y su `welcome` SUSTITUYE el
     * documento del editor. Un registro sin `_puck_data` (legacy, importado, creado por la API) se
     * abre con un documento sembrado EN LOCAL —el HTML envuelto en un HTMLEmbed y los campos del
     * registro en el root—, que la sala no conoce: el `welcome` lo pisaba con `{}` y el lienzo, el
     * título, el extracto y el SEO se abrían vacíos (y un guardado los habría borrado). Con `false`
     * el editor no se une a la sala; tras el primer guardado el registro ya tiene documento y la
     * siguiente apertura colabora con normalidad.
     */
    hasStoredDocument?: boolean;
    /** Slug del registro — habilita "Vista Previa" (/preview/slug). */
    previewSlug?: string;
    /** Post type of the entry being edited, sent with the preview (lib/previewHref) so a page that shares the slug does not answer for it. */
    previewType?: string;
    /** Raíz del breadcrumb (string ES fuente, traducido con trStr) — "Entradas" en posts. */
    breadcrumbRoot?: string;
    /** Campos ROOT del tipo (rootFieldsPage / rootFieldsPost) — la asimetría del CMS (W41). */
    rootFields: Record<string, VersoField>;
    /**
     * Qué ES la ruta editada, para la plantilla del tema en el canvas (W30): `page` en el editor
     * de páginas (default), `single` (+ templatePostType="post") en el de posts — la MISMA
     * identidad que el legacy pasa a CanvasTemplateContext. El pick del autor (_wjs_template) NO
     * viaja por props: VersoThemeTemplate lo lee EN VIVO del root del store.
     */
    templateKind?: TemplateKind;
    templatePostType?: string;
    /**
     * Expone el EditorHandle vivo al camino de guardado del padre (getData() sin mirrors,
     * commitInline() como flush pre-guardado — el sustituto de window.puckGetData/puckCommitActive).
     */
    handleRef?: React.MutableRefObject<EditorHandle | null>;
}

const VIEWPORT_ICON: Record<DeviceKind, string> = {
    desktop: "desktop_windows",
    tablet: "tablet_mac",
    mobile: "smartphone",
};
const VIEWPORT_LABEL: Record<DeviceKind, string> = {
    desktop: "Escritorio",
    tablet: "Tableta",
    mobile: "Móvil",
};
const VIEWPORT_ORDER: DeviceKind[] = ["desktop", "tablet", "mobile"];

const selectState = (s: VersoEditorState): VersoEditorState => s;
const selectSelectedId = (s: VersoEditorState): string | null => s.selection.nodeId;

/** Debajo de escritorio amplio los paneles son sheets: una tableta no puede sostener 3 columnas. */
const isCompact = () => typeof window !== "undefined" && window.innerWidth < 1280;
const FOCUSABLE_SELECTOR = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** Escape defensivo del id para el selector de atributo (los ids son UUID, pero jamás confiar). */
const cssAttrEscape = (id: string): string =>
    typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id.replace(/["\\]/g, "\\$&");

/**
 * Guías del canvas (W06/W56): contornos discontinuos en cada bloque + overlay de medidas
 * padding/margin del bloque SELECCIONADO, repintado en scroll/resize del iframe — la espec del
 * GuidesController legacy sobre canvasGuides COMPARTIDO, re-apuntado a data-wjs-block-id (el
 * atributo que VersoBlock estampa). Pintado DOM-only dentro del documento del iframe.
 */
function VersoGuidesController({
    handle,
    frameDoc,
    enabled,
}: {
    handle: EditorHandle;
    frameDoc: Document | null;
    enabled: boolean;
}) {
    const selId = useStoreSlice(handle, selectSelectedId);
    useEffect(() => {
        const doc = frameDoc;
        if (!doc) return;
        setOutlineMode(doc, enabled);
        if (!enabled) {
            showSpacingOverlay(doc, null);
            return;
        }
        const paint = () =>
            showSpacingOverlay(doc, selId ? doc.querySelector(`[${VERSO_BLOCK_ATTR}="${cssAttrEscape(selId)}"]`) : null);
        paint();
        doc.addEventListener("scroll", paint, true);
        doc.defaultView?.addEventListener("resize", paint);
        return () => {
            doc.removeEventListener("scroll", paint, true);
            doc.defaultView?.removeEventListener("resize", paint);
            showSpacingOverlay(doc, null);
        };
    }, [enabled, selId, frameDoc]);
    return null;
}

/** Segmented control del header (piel exacta del ViewportControls del editor actual). */
function HeaderViewportControls({ value, onChange }: { value: DeviceKind; onChange: (v: DeviceKind) => void }) {
    const { language } = useI18n();
    return (
        <div className="hidden xl:flex items-center bg-[var(--ed-surface-container)] p-1 rounded-xl border border-[var(--ed-outline-variant)]">
            {VIEWPORT_ORDER.map((v) => (
                <button
                    key={v}
                    type="button"
                    title={trStr(VIEWPORT_LABEL[v], language)}
                    aria-label={trStr(VIEWPORT_LABEL[v], language)}
                    aria-pressed={value === v}
                    onClick={() => onChange(v)}
                    className={`w-8 h-8 rounded-lg flex items-center justify-center transition-[color,background-color,box-shadow] ${
                        value === v
                            ? "bg-[var(--ed-surface-container-lowest)] shadow-sm text-[var(--ed-primary)]"
                            : "text-[var(--ed-on-surface-variant)] hover:text-[var(--ed-primary)]"
                    }`}
                >
                    <MSym name={VIEWPORT_ICON[v]} size={18} />
                </button>
            ))}
        </div>
    );
}

/** Undo/redo del header — piel exacta de HistoryControls, sobre el handle de Verso (W01). */
function HistoryControls({ handle }: { handle: EditorHandle }) {
    const { language } = useI18n();
    // El chrome re-renderiza con cada notificación del store (useStoreSlice en el padre): leer
    // canUndo/canRedo directo del handle aquí es correcto porque este componente re-renderiza con él.
    const btn = (enabled: boolean, icon: string, title: string, onClick: () => void) => (
        <button
            type="button"
            title={title}
            disabled={!enabled}
            onClick={onClick}
            className={`verso-icon-button w-9 h-9 pointer-coarse:w-11 pointer-coarse:h-11 rounded-lg flex items-center justify-center transition-colors ${
                enabled
                    ? "text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container)]"
                    : "text-[var(--ed-outline-variant)] cursor-not-allowed"
            }`}
        >
            <MSym name={icon} size={20} />
        </button>
    );
    return (
        <div className="flex items-center gap-0.5">
            {btn(handle.canUndo(), "undo", trStr("Deshacer (Ctrl+Z)", language), () => handle.undo())}
            {btn(handle.canRedo(), "redo", trStr("Rehacer (Ctrl+Shift+Z)", language), () => handle.redo())}
        </div>
    );
}

export default function VersoEditor({
    initialData,
    onChange,
    status = "draft",
    onStatusChange,
    scheduleDate = "",
    onScheduleDateChange,
    saving = false,
    hasChanges = true,
    onSave,
    onCancel,
    pageId,
    hasStoredDocument = true,
    previewSlug,
    previewType,
    breadcrumbRoot,
    rootFields,
    templateKind = "page",
    templatePostType,
    handleRef,
}: VersoEditorProps) {
    const { t, language } = useI18n();
    const { alert, confirm, prompt } = useModal();

    /* ---------------- motor: registry + handle + geometría ---------------- */

    const registry = useMemo<BlockRegistry>(() => {
        const r = createBlockRegistry();
        registerCoreBlocks(r);
        // Bloques ESTÁTICOS de plugins in-tree (dev, generate-verso-plugin-registry.js): síncrono al
        // crear el registry — presentes desde el primer render, como el merge estático del legacy
        // (versoConfig) y ANTES de createEditor, para que makeSlotResolver los conozca al normalizar.
        registerStaticPluginBlocks(r);
        return r;
    }, []);
    // F4: los bloques de plugin de marketplace se registran POST-hidratación en el registry VIVO
    // (identidad estable — jamás se recrea). La versión es la dependencia real de todo derivado del
    // registry: sin ella, este useMemo nunca vería los bloques nuevos (registry no cambia de identidad).
    const registryVersion = useRegistryVersion(registry);
    const componentMap = useMemo<VersoComponentMap>(() => {
        void registryVersion; // dependencia deliberada: un register() debe regenerar el mapa
        const map: VersoComponentMap = {};
        for (const def of registry.list()) map[def.type] = def.render as VersoComponentMap[string];
        return map;
    }, [registry, registryVersion]);

    // El handle se crea UNA vez (los cambios posteriores del prop initialData no recrean el
    // editor — mismo contrato que el `data` no controlado del wrapper actual).
    const [handle] = useState<EditorHandle>(() =>
        createEditor({
            initialData: initialData ?? { content: [], root: {} },
            isSlot: makeSlotResolver(registry),
        }),
    );
    // onChange del padre: suscripción por slice del doc (una notificación por transacción
    // confirmada / undo / redo — la misma cadencia que el onChange nativo de createEditor),
    // vía ref para que un callback inline no re-suscriba.
    const onChangeRef = useRef(onChange);
    useEffect(() => {
        onChangeRef.current = onChange;
    }, [onChange]);
    useEffect(
        () =>
            handle.subscribe(
                () => onChangeRef.current(handle.getData()),
                (s) => s.doc,
            ),
        [handle],
    );
    const geometry = useMemo(() => new GeometryStore(), []);
    useEffect(
        () => () => {
            handle.destroy();
            geometry.destroy();
        },
        [handle, geometry],
    );

    // Handle vivo para el camino de guardado del padre (getData sin mirrors, W49).
    useEffect(() => {
        if (!handleRef) return;
        handleRef.current = handle;
        return () => {
            handleRef.current = null;
        };
    }, [handle, handleRef]);

    const state = useStoreSlice(handle, selectState);
    const isDragging = state.dragPreview !== null;
    const rootProps = (state.doc.root.props as Record<string, unknown> | undefined) ?? {};
    const docTitle =
        (typeof rootProps.title === "string" && rootProps.title) ||
        (typeof state.doc.root.title === "string" && state.doc.root.title) ||
        "";

    /* ---------------- canvas: frame + selección + inline ---------------- */

    const [frameDoc, setFrameDoc] = useState<Document | null>(null);
    const onFrameReady = useCallback(
        (doc: Document) => {
            setFrameDoc(doc);
            geometry.attachFrame(doc, doc.defaultView, window);
        },
        [geometry],
    );
    const onBlockElement = useCallback(
        (id: string, el: HTMLElement | null) => geometry.registerElement(id, el),
        [geometry],
    );

    // F4: bloques de plugin de marketplace en runtime — mismo timing que el legacy (useEffect tras
    // montar, jamás SSR; hydration-safety documentada en pluginBlocks.ts). Un plugin caído degrada en
    // silencio; frameDoc recibe el CSS de bloque de los plugins que entregaron bloques (el canvas es
    // un iframe con documento propio — el <link> del documento padre no le llega).
    useVersoPluginBlocks(registry, frameDoc);

    // Selección por click + edición inline por doble click (capture en el doc del iframe).
    // CANVAS INERTE A NAVEGACIÓN (mismo defecto cazado en el editor de chrome): bloques como
    // Button o PostsGrid renderizan enlaces, y el árbol portaleado comparte el router del PADRE
    // — un click navegaba el admin entero. preventDefault en capture cancela el default del
    // navegador Y next/link (respeta defaultPrevented); la selección y el dblclick inline siguen
    // funcionando (el caret de contenteditable se coloca en mousedown, no en click).
    useEffect(() => {
        if (!frameDoc) return;
        const onClick = (e: Event) => {
            const target = e.target as Element | null;
            // F6: un click en el BubbleMenu de la sesión inline (portal en el body
            // del iframe, fuera de todo bloque) NO es un click de selección — sin
            // este guard deseleccionaba (select(null)) en mitad de la sesión.
            if (target?.closest?.("[data-wjs-inline-bubble]")) return;
            if (target?.closest?.("a, button, [type='submit']")) e.preventDefault();
            // Un click de selección solo ocurre después de terminar el gesto. Si el navegador
            // perdió pointerup al cruzar iframe/ventana, elimina el preview huérfano para que los
            // inspectores no permanezcan bloqueados por un arrastre que ya no existe.
            if (handle.getState().dragPreview) handle.setDragPreview(null);
            // The STORE key, not props.id: they diverge as soon as the doc has been through the
            // CRDT, and `select` drops an id it cannot find — silently (see render/nodeKey.ts).
            handle.select(nodeKeyFromTarget(target));
        };
        const onDblClick = (e: Event) => {
            const id = nodeKeyFromTarget(e.target);
            if (id) editSelectedInline(handle, registry, id);
        };
        frameDoc.addEventListener("click", onClick, true);
        frameDoc.addEventListener("dblclick", onDblClick, true);
        return () => {
            frameDoc.removeEventListener("click", onClick, true);
            frameDoc.removeEventListener("dblclick", onDblClick, true);
        };
    }, [frameDoc, handle, registry]);

    /* ---------------- inserción (paleta / tap) ---------------- */

    const insertType = useCallback(
        (type: string) => {
            const def = registry.get(type);
            if (!def) return;
            const id = crypto.randomUUID();
            // Defaults + the empty slots a fresh container needs (shared with drag-and-drop).
            const item: VersoItem = { type, props: newBlockProps(def, language, id) };
            const doc = handle.getDoc();
            const selected = handle.getState().selection.nodeId;
            const node = selected ? doc.nodes[selected] : undefined;
            // A selected CONTAINER with an empty zone receives the block INSIDE it: an empty Section or
            // column could only be filled by dragging, which on a phone or tablet is the one gesture
            // nothing offers (QA M1-08). With every zone filled, the block goes after it, as before.
            // Only a zone the canvas paints (insertZone.ts): Columns keeps col-2 while it shows two.
            const emptyZone = node ? pickInsertZone(node.id, node.slots || {}, frameDoc) : undefined;
            const parentId = node ? (emptyZone ? node.id : node.parentId) : ROOT_ID;
            const slotKey = node ? (emptyZone ?? node.slotKey) : ROOT_SLOT;
            const index = node ? (emptyZone ? 0 : node.index + 1) : doc.rootChildren.length;
            if (handle.transact((tx) => tx.insertNode(item, parentId, slotKey, index), { label: `Insertar ${type}` })) {
                handle.select(id);
            }
        },
        [registry, handle, language, frameDoc],
    );

    /* ---------------- chrome UI state + prefs persistidas ---------------- */

    const [showSidebar, setShowSidebar] = useState(true);
    const [showProperties, setShowProperties] = useState(true);
    const [isUiLoaded, setIsUiLoaded] = useState(false);
    const [railView, setRailView] = useState<"blocks" | "outline" | "patterns">("blocks");
    const [mobileSheet, setMobileSheet] = useState<"left" | "right" | null>(null);
    const [viewport, setViewport] = useState<DeviceKind>("desktop");
    const [cmdkOpen, setCmdkOpen] = useState(false);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [findOpen, setFindOpen] = useState(false);
    const closeFind = useCallback(() => setFindOpen(false), []);
    const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);
    const [toastMsg, setToastMsg] = useState<string | null>(null);
    const [savedAt, setSavedAt] = useState<Date | null>(null);
    const [lastSaveWasAuto, setLastSaveWasAuto] = useState(false);
    // Superficies (ola 4): media (modal Recursos), revisiones, notas, a11y y guías (W22-W25, W06).
    const [mediaOpen, setMediaOpen] = useState(false);
    const [showRevisions, setShowRevisions] = useState(false);
    const [commentsOpen, setCommentsOpen] = useState(false);
    const [guidesOn, setGuidesOn] = useState(false);
    // Below xl the header has no room for history, status, date, preview, replay and guides: they live
    // in the «Más opciones» menu, so none of them is desktop-only.
    const [moreOpen, setMoreOpen] = useState(false);
    const moreRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        if (!moreOpen) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMoreOpen(false); };
        const onDown = (e: PointerEvent) => { if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false); };
        document.addEventListener("keydown", onKey);
        document.addEventListener("pointerdown", onDown);
        return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("pointerdown", onDown); };
    }, [moreOpen]);
    const [a11yOpen, setA11yOpen] = useState(false);
    const [a11yIssues, setA11yIssues] = useState<A11yIssue[]>([]);
    const [a11yRunning, setA11yRunning] = useState(false);
    const a11yPanelRef = useRef<HTMLDivElement | null>(null);
    const a11yPreviousFocusRef = useRef<HTMLElement | null>(null);

    // Contrato duro (W13): mismas claves EXACTAS que el editor actual, cargadas al montar ANTES
    // de persistir (para no pisar el default). localStorage no existe en SSR — no puede ser un
    // useState initializer (impuro en render); es la misma secuencia del PuckEditor legacy (retirado).
    useEffect(() => {
        const savedSidebar = localStorage.getItem("verso_show_sidebar");
        const savedProps = localStorage.getItem("verso_show_properties");
        if (savedSidebar !== null) setShowSidebar(savedSidebar === "true");
        if (savedProps !== null) setShowProperties(savedProps === "true");
        setIsUiLoaded(true);
    }, []);
    useEffect(() => {
        if (isUiLoaded) localStorage.setItem("verso_show_sidebar", String(showSidebar));
    }, [showSidebar, isUiLoaded]);
    useEffect(() => {
        if (isUiLoaded) localStorage.setItem("verso_show_properties", String(showProperties));
    }, [showProperties, isUiLoaded]);

    useEffect(() => {
        if (!toastMsg) return;
        const timer = setTimeout(() => setToastMsg(null), 4000);
        return () => clearTimeout(timer);
    }, [toastMsg]);

    // El auditor es un diálogo lateral real: conserva/restaura el foco, cierra con Escape y no
    // deja que Tab se pierda bajo el scrim. Las hojas de navegación compacta cierran con Escape.
    useEffect(() => {
        if (!a11yOpen && !mobileSheet) return;
        if (a11yOpen) {
            a11yPreviousFocusRef.current = document.activeElement as HTMLElement | null;
            requestAnimationFrame(() => a11yPanelRef.current?.focus());
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                if (a11yOpen) setA11yOpen(false);
                else setMobileSheet(null);
                return;
            }
            if (event.key !== "Tab" || !a11yOpen) return;
            const panel = a11yPanelRef.current;
            if (!panel) return;
            const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
                .filter((el) => !el.hasAttribute("disabled") && el.getClientRects().length > 0);
            if (!focusable.length) {
                event.preventDefault();
                panel.focus();
                return;
            }
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
                event.preventDefault();
                first.focus();
            }
        };
        document.addEventListener("keydown", onKeyDown, true);
        return () => {
            document.removeEventListener("keydown", onKeyDown, true);
            if (a11yOpen) {
                a11yPreviousFocusRef.current?.focus();
                a11yPreviousFocusRef.current = null;
            }
        };
    }, [a11yOpen, mobileSheet]);

    /* ---------------- guardado: manual + autosave + preview ---------------- */

    // `handleManualSave` vive AHORA debajo de la sesión de colaboración (busca «guardado manual»):
    // necesita el `flush` del outbox y leerlo por ref obligaba a pasar ese ref, durante el render, a
    // la fábrica de acciones de la paleta — lo que rechaza react-hooks/refs. `collab.flush` es un
    // useCallback de identidad estable, así que la dependencia no cambia nada de la cadencia.

    // Autosave: solo drafts, pisos 8000/30000 (autosavePolicy), flag {autosave:true}, un fallo
    // (ok===false o excepción) no estampa nada — mismo efecto que el wrapper actual (W10).
    const lastAutosaveRef = useRef(0);
    useEffect(() => {
        if (!shouldRunAutosave({ status, hasOnSave: !!onSave, hasChanges, saving })) return;
        if (!onSave) return; // narrowing TS; shouldRunAutosave ya lo exigió
        const wait = computeAutosaveWaitMs(Date.now(), lastAutosaveRef.current);
        const timer = setTimeout(async () => {
            lastAutosaveRef.current = Date.now();
            const ok = await runBackgroundSave(onSave);
            if (!ok) return;
            setSavedAt(new Date());
            setLastSaveWasAuto(true);
        }, wait);
        return () => clearTimeout(timer);
    }, [status, onSave, hasChanges, saving]);

    // Vista previa real (W12): guarda primero si hay cambios (ignora el error — se previsualiza
    // lo último guardado) y abre /preview/<slug> en pestaña nueva.
    const handlePreview = useCallback(async () => {
        try {
            if (hasChanges && onSave) await onSave();
        } catch {
            /* preview igualmente — el usuario ve el último estado guardado */
        }
        if (previewSlug) window.open(previewHref(previewSlug, previewType), "_blank", "noopener");
    }, [hasChanges, onSave, previewSlug, previewType]);

    // Salir (chevron/breadcrumb): con cambios sin guardar se pregunta antes — router.back() del host
    // es navegación de SPA, que el beforeunload de UnsavedChangesContext no ve, y descartaba el
    // trabajo en silencio.
    const handleExit = useCallback(async () => {
        if (!onCancel) return;
        if (hasChanges && onSave) {
            const leave = await confirm(
                trStr("Tienes cambios sin guardar. ¿Salir del editor sin guardarlos?", language),
                trStr("Salir sin guardar", language),
                true,
            );
            if (!leave) return;
        }
        onCancel();
    }, [onCancel, hasChanges, onSave, confirm, language]);

    /* ---------------- colaboración en vivo (F8.4) ---------------- */

    // `hasStoredDocument` se congela AL MONTAR, igual que `initialData`: el documento sembrado es el
    // de la carga, y que el primer guardado cree el `_puck_data` no convierte a mitad de sesión el
    // lienzo local en el de la sala (su `welcome` reemplazaría lo que se está editando).
    const [collabEligible] = useState(hasStoredDocument);

    // El root SEMBRADO por el host al montar (slug, categoría, extracto, SEO… del REGISTRO). El
    // documento de la sala es el `_puck_data` guardado, que puede no traer esas claves — p. ej. una
    // copia hecha con «Duplicar» —, y reemplazarlo todo dejaba el campo «Slug» y la categoría en blanco.
    const recordSeedRef = useRef<VersoData["root"] | undefined>(initialData?.root);

    /**
     * La bandera se lee en un EFECTO, no en el render: mira `localStorage`, que en SSR no existe y
     * que además haría divergir el HTML del servidor del primer render del cliente (hydration
     * mismatch). Arrancar en `false` y encender tras montar es exactamente la secuencia del resto
     * de preferencias de este editor (`verso_show_sidebar`).
     */
    const [collabEnabled, setCollabEnabled] = useState(false);
    useEffect(() => setCollabEnabled(collabEligible && isCollabEnabled()), [collabEligible]);

    /**
     * Los resolutores viajan al hook y ENTRAN en las deps de su sesión: si cambiaran de identidad
     * en cada render, la sala se reabriría en bucle. Se memorizan sobre `registry`, cuya identidad
     * es estable de por vida, y leen el registry EN VIVO — así un bloque de plugin registrado más
     * tarde se resuelve bien sin reabrir la sesión.
     */
    const slotResolver = useMemo(() => makeSlotResolver(registry), [registry]);
    const richTextResolver = useMemo(() => makeRichTextResolver(registry), [registry]);

    const collab = useVersoCollab({
        postId: pageId ?? null,
        enabled: collabEnabled,
        isSlot: slotResolver,
        isRichText: richTextResolver,
        /**
         * Documento INICIAL de la sala. `resetHistory` porque la pila de deshacer de un editor
         * recién montado no describe nada de este documento.
         *
         * VENTANA CONOCIDA Y DECLARADA: entre montar el editor y recibir este `welcome` (un ida y
         * vuelta de SSE) lo que se teclee es local y este documento lo pisa. En la práctica es el
         * instante de carga; con el canal abierto no vuelve a ocurrir.
         */
        onReady: (doc) => {
            handle.applyRemoteDoc(withRecordSeed(doc, recordSeedRef.current), { resetHistory: true });
        },
        /** Ops AJENAS ya proyectadas: se publican sin entrada de historia (regla 1 del hook). */
        onRemoteDoc: (doc) => {
            handle.applyRemoteDoc(withRecordSeed(doc, recordSeedRef.current));
        },
    });

    const collabLive = collab.status === "live" || collab.status === "degraded";
    const settledLabel = settledPrimaryLabel({ saving, hasChanges, inlineEditing: state.inlineEditingId !== null, status });
    const sendCollabCommand = collab.sendCommand;
    const setCollabSelection = collab.setSelection;
    const collabFlush = collab.flush;

    /* ---------------- guardado manual ---------------- */

    /**
     * Envío del outbox de colaboración ANTES de un guardado explícito: el snapshot que se persiste
     * y las ops que ven los demás tienen que contar la misma historia. Con la colaboración apagada
     * `flush` es un no-op, igual que lo era el ref todavía sin rellenar.
     */
    const handleManualSave = useCallback(async () => {
        if (!onSave) return;
        await collabFlush().catch(() => undefined);
        const ok = await runManualSave(onSave);
        if (!ok) return;
        setSavedAt(new Date());
        setLastSaveWasAuto(false);
        setToastMsg(trStr("¡Cambios guardados con éxito!", language));
    }, [onSave, language, collabFlush]);

    /**
     * SALIDA. El sink del store entrega los comandos EFECTIVOS (índices clampados, `idMap`
     * materializado) — que es lo único que `sendCommand` puede traducir sin que emisor y receptor
     * apliquen cosas distintas (regla 2 del hook).
     *
     * Los TRES orígenes viajan, deshacer incluido: un `undo` es una edición como cualquier otra y
     * los demás tienen que verla. Lo que jamás vuelve por aquí es lo que entra por
     * `applyRemoteDoc` (el store no lo emite), así que no hay eco.
     */
    useEffect(() => {
        if (!collabEnabled) return;
        return handle.subscribeCommands(({ commands }) => {
            for (const command of commands) sendCollabCommand(command);
        });
    }, [handle, collabEnabled, sendCollabCommand]);

    /**
     * PRESENCIA. La edición inline manda sobre la selección de bloque: si estoy escribiendo dentro
     * de un bloque, lo que los demás tienen que ver es eso, no que lo tengo "seleccionado". El
     * `field` es el que el bloque DECLARA como destino inline (registry), no una adivinanza.
     */
    const selectedNodeId = state.selection.nodeId;
    const inlineNodeId = state.inlineEditingId;
    useEffect(() => {
        if (!collabEnabled) return;
        const nodeId = inlineNodeId ?? selectedNodeId;
        if (!nodeId) {
            setCollabSelection(null);
            return;
        }
        const type = handle.getDoc().nodes[nodeId]?.type;
        const field = inlineNodeId && type ? registry.get(type)?.inline?.prop : undefined;
        setCollabSelection({ nodeId, ...(field ? { field } : {}) });
    }, [collabEnabled, selectedNodeId, inlineNodeId, handle, registry, setCollabSelection]);

    // Aviso: se descarta por instante (`at`), no por un booleano — así un aviso NUEVO con el mismo
    // código vuelve a aparecer en vez de quedarse oculto por el descarte del anterior.
    const [dismissedNoticeAt, setDismissedNoticeAt] = useState(0);
    const visibleNotice = collab.notice && collab.notice.at !== dismissedNoticeAt ? collab.notice : null;
    const remoteSels = useMemo(() => remoteSelections(collab.members), [collab.members]);

    /* ---------------- presencia (W09, módulo presence.ts) ---------------- */

    const [coEditors, setCoEditors] = useState<PresenceEditor[]>([]);
    useEffect(() => {
        // Con el canal en vivo, el heartbeat de 10s sobra: la presencia real llega por la sala (y
        // dos chips diciendo lo mismo con distinta latencia es peor que uno).
        if (!pageId || collabLive) return;
        return startPresenceHeartbeat(pageId, setCoEditors);
    }, [pageId, collabLive]);

    /* ---------------- a11y (W20/W25): audit sobre el doc del canvas ---------------- */

    const runAudit = useCallback(() => {
        if (!frameDoc) return;
        setA11yRunning(true);
        // Frame siguiente: que el estado "analizando" pinte antes de un escaneo pesado (legacy).
        requestAnimationFrame(() => {
            try {
                setA11yIssues(runVersoA11yAudit(frameDoc));
            } finally {
                setA11yRunning(false);
            }
        });
    }, [frameDoc]);
    // En Verso el id del issue ES la clave del nodo: seleccionar es directo (sin zona compuesta
    // ni store interno — el selectBlockById del legacy queda superseded por diseño).
    const selectBlockById = useCallback(
        (blockId?: string) => {
            if (blockId) handle.select(blockId);
        },
        [handle],
    );

    /* ---------------- media (W22): Recursos + picker de campos external ---------------- */

    // Elegir en la biblioteca inserta un bloque Image AL FINAL (misma semántica que el legacy):
    // sourceUrl RELATIVO, nunca guid (incrusta el host de subida); una transacción = un undo.
    //
    // El bloque nace ya con sus props de imagen responsive (srcSet/srcSetModern/imgWidth/imgHeight)
    // derivadas del MediaItem que acaba de elegirse: son las que convierten el <img> del render
    // público en un <picture> con las variantes WebP/AVIF que la subida generó. Aquí NO hace falta el
    // registro del picker (rememberPickedMedia) porque tenemos el MediaItem entero delante; lo que
    // esa vía resuelve es el caso del panel, donde el campo solo ve una URL. Ver la cabecera de
    // lib/imageSrcset.ts.
    const insertMediaItem = useCallback(
        (item: MediaItem) => {
            setMediaOpen(false);
            const def = registry.get("Image");
            if (!def) return;
            const defaults = localizedDefaults(def.defaultProps, language);
            const id = crypto.randomUUID();
            const block: VersoItem = {
                type: "Image",
                props: {
                    ...defaults,
                    id,
                    src: item.sourceUrl || item.guid,
                    alt: item.title || "",
                    ...imageMediaPropsForItem(item),
                },
            };
            const doc = handle.getDoc();
            handle.transact((tx) => tx.insertNode(block, ROOT_ID, ROOT_SLOT, doc.rootChildren.length), {
                label: "Insertar Image",
            });
        },
        [handle, registry, language],
    );

    // Picker inyectado de los campos `external` (VersoFieldControl): el MISMO MediaPickerModal,
    // registrando el MediaItem completo (rememberPickedMedia) para que el srcSet se derive igual
    // que en el legacy; field.mapProp lo aplica el propio control al seleccionar.
    const renderExternalPicker = useCallback<RenderExternalPicker>(
        ({ field, onSelect, close }) => (
            <MediaPickerModal
                isOpen
                onClose={close}
                // A field may restrict the kind of file (the featured image: images only).
                mimeType={typeof field.initialFilters?.mimeType === "string" ? field.initialFilters.mimeType : undefined}
                onSelect={(item) => {
                    rememberPickedMedia(item);
                    onSelect(item);
                }}
            />
        ),
        [],
    );

    /* ---------------- revisiones (W23): restaurar = restore + reload (legacy) ---------------- */

    const handleRestore = useCallback(
        async (revision: Revision) => {
            if (!pageId) return;
            try {
                await revisionsApi.restore(revision.id);
                // Tras restaurar, recargar es la única vía de re-hidratar TODO el estado (legacy).
                window.location.reload();
            } catch (error) {
                console.error("Failed to restore revision:", error);
                await alert("Failed to restore revision. Please try again.", "Error");
            }
        },
        [pageId, alert],
    );

    /* ---------------- paleta ⌘K: acciones (W29) ---------------- */

    // Export de página (paridad legacy): JSON del HANDLE VIVO, blob + anchor con revoke diferido.
    const handleExportDoc = useCallback(
        (data: VersoData) => {
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = `wordjs-page-${pageId ?? "borrador"}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        },
        [pageId],
    );

    // Import de página: file picker + validación de forma + confirm modal (NUNCA window.confirm —
    // congela el in-app browser) + replaceData vía importDataIntoHandle = UNA entrada de undo.
    const handleImportDoc = useCallback(() => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "application/json,.json";
        input.onchange = async () => {
            const f = input.files?.[0];
            if (!f) return;
            try {
                const parsed: unknown = JSON.parse(await f.text());
                if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { content?: unknown }).content)) {
                    throw new Error("shape");
                }
                const ok = await confirm(
                    trStr("¿Reemplazar todo el contenido de la página con el archivo importado?", language),
                    trStr("Importar", language),
                );
                if (!ok) return;
                if (importDataIntoHandle(handle, parsed)) setToastMsg(trStr("Página importada", language));
            } catch {
                await alert(trStr("El archivo no es una página válida", language), "Error");
            }
        };
        input.click();
    }, [confirm, alert, handle, language]);

    // "Guardar bloque como símbolo" (W35): subtree seleccionado → símbolo sincronizado vía
    // symbolsApi (strip de props resueltas en saveSelectedAsSymbol); toast/alert del legacy.
    const handleSaveSymbol = useCallback(() => {
        void (async () => {
            const result = await saveSelectedAsSymbol(handle, {
                create: (name, items) => symbolsApi.create(name, items),
                labelOf: (type) => trStr(registry.get(type)?.label || type, language),
                askName: (suggested) => prompt(
                    trStr("Así lo encontrarás en la biblioteca de símbolos.", language),
                    trStr("Guardar como símbolo", language),
                    { defaultValue: suggested, placeholder: trStr("Nombre del símbolo", language) },
                ),
            });
            if (result === "saved") setToastMsg(trStr("Símbolo guardado", language));
            else if (result === "error") await alert(trStr("No se pudo guardar el símbolo", language), "Error");
        })();
    }, [handle, registry, language, alert, prompt]);

    // Las acciones dependientes de selección la leen PEREZOSAMENTE del handle al ejecutarse
    // (buildVersoPaletteActions) — la paleta sobrevive cambios de selección sin regenerarse.
    const paletteActions = useMemo(
        () =>
            buildVersoPaletteActions({
                handle,
                tr: (s) => trStr(s, language),
                status,
                hasSave: !!onSave,
                hasPreview: !!previewSlug,
                save: () => {
                    void handleManualSave();
                },
                preview: () => {
                    void handlePreview();
                },
                exportDoc: handleExportDoc,
                importDoc: handleImportDoc,
                toast: setToastMsg,
                openPageSettings: () => {
                    handle.select(null);
                    if (isCompact()) setMobileSheet("right");
                    else setShowProperties(true);
                },
                openOutline: () => {
                    setRailView("outline");
                    if (isCompact()) setMobileSheet("left");
                    else setShowSidebar(true);
                },
                replayAnims: () => {
                    if (frameDoc) replayAnimations(frameDoc);
                },
                hasPage: !!pageId,
                openMedia: () => {
                    setShowRevisions(false);
                    setCommentsOpen(false);
                    setA11yOpen(false);
                    setMediaOpen(true);
                },
                openRevisions: () => {
                    setCommentsOpen(false);
                    setA11yOpen(false);
                    setShowRevisions(true);
                },
                openComments: () => {
                    setShowRevisions(false);
                    setA11yOpen(false);
                    setCommentsOpen(true);
                },
                openA11y: () => {
                    setShowRevisions(false);
                    setCommentsOpen(false);
                    setA11yOpen(true);
                    runAudit();
                },
                toggleGuides: () => setGuidesOn((v) => !v),
                saveSymbol: handleSaveSymbol,
                openShortcuts: () => setShortcutsOpen(true),
                openFindReplace: () => setFindOpen(true),
                registry,
            }),
        [registry, handle, language, status, onSave, previewSlug, handleManualSave, handlePreview, handleExportDoc, handleImportDoc, frameDoc, pageId, runAudit, handleSaveSymbol],
    );

    /* ---------------- geometría del canvas (piel PreviewFrame) ---------------- */

    // ¿Ventana compacta (paneles como sheets: teléfono/tableta)? Solo ahí el lienzo estrecho se
    // pinta a su ancho real. En escritorio, «Escritorio» se renderiza SIEMPRE a 1280 y se escala:
    // con los dos paneles abiertos en un portátil de 1280-1366 px el área queda por debajo de 640 y
    // el lienzo enseñaba el diseño MÓVIL del sitio bajo el botón «Escritorio» seleccionado.
    const [compactWindow, setCompactWindow] = useState(false);
    useEffect(() => {
        const mq = window.matchMedia("(max-width: 1279.98px)");
        const sync = () => setCompactWindow(mq.matches);
        sync();
        mq.addEventListener("change", sync);
        return () => mq.removeEventListener("change", sync);
    }, []);

    const areaRef = useRef<HTMLDivElement | null>(null);
    const area = useAreaSize(areaRef);
    const isDesktop = viewport === "desktop";
    const isNarrow = compactWindow && area.width > 0 && area.width < 640;
    const PAD = isNarrow ? 12 : isDesktop ? 28 : 24;
    const availW = Math.max(280, area.width - PAD * 2);
    const availH = Math.max(320, area.height - PAD * 2);
    const frameW = isNarrow ? availW : DEVICE_WIDTHS[viewport];
    const scale = Math.min(1, availW / frameW);
    const innerH = availH / scale;
    // Nota: no hace falta el hack de resize a 350ms del editor viejo — el ResizeObserver de
    // useAreaSize re-mide solo mientras la transición de anchura del panel corre (W14).

    const emptyCanvas = state.doc.rootChildren.length === 0;

    const railItems = [
        { id: "blocks" as const, icon: "add_box", label: trStr("Bloques", language) },
        { id: "outline" as const, icon: "layers", label: trStr("Estructura", language) },
        { id: "patterns" as const, icon: "dashboard_customize", label: trStr("Plantillas", language) },
    ];
    const modalSurfaceOpen = cmdkOpen || mediaOpen || showRevisions || commentsOpen || a11yOpen || shortcutsOpen;

    return (
        // Safe-area padding: the admin viewport is `viewport-fit=cover` (app/admin/layout.tsx), so in
        // landscape on a notched phone this fixed workspace would otherwise start under the notch. env()
        // is 0 everywhere else — on desktop this is exactly the old box.
        <div className="verso-container fixed inset-0 z-50 bg-[var(--ed-surface)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
            <a href="#verso-canvas" className="verso-skip-link">
                {trStr("Saltar al lienzo", language)}
            </a>
            <div className="verso-shell flex flex-col w-full overflow-hidden">
                {/* Capa global de atajos (capture en window + iframe; re-attach en onFrameReady) */}
                <EditorHotkeys
                    handle={handle}
                    registry={registry}
                    frameDocument={frameDoc}
                    onSave={handleManualSave}
                    onCommandPalette={() => setCmdkOpen((v) => !v)}
                    onShortcuts={() => setShortcutsOpen(true)}
                    onFindReplace={() => setFindOpen(true)}
                />

                <ShortcutsDialog open={shortcutsOpen} onClose={closeShortcuts} />
                <FindReplaceDialog open={findOpen} onClose={closeFind} handle={handle} registry={registry} frameDocument={frameDoc} />

                {/* ⌘K — CommandPalette completa (W29): acciones + inserción de bloques (portal a <body>) */}
                <VersoCommandPalette
                    open={cmdkOpen}
                    onClose={() => setCmdkOpen(false)}
                    registry={registry}
                    actions={paletteActions}
                    onInsertBlock={insertType}
                />

                {/* HEADER — jerarquía adaptativa: contexto, herramientas y una única acción primaria. */}
                <header className="verso-header h-14 xl:h-16 shrink-0 z-50 relative flex items-center justify-between gap-2 xl:gap-4 px-3 xl:px-5">
                    {/* Izquierda: wordmark + breadcrumb */}
                    <div className="flex items-center gap-2.5 xl:gap-3 min-w-0 flex-1 xl:flex-initial">
                        {onCancel && (
                            <button
                                type="button"
                                onClick={() => void handleExit()}
                                title={t("editor.cancel")}
                                aria-label={t("editor.cancel")}
                                className="xl:hidden verso-icon-button w-10 h-10 -ml-1 shrink-0 rounded-xl flex items-center justify-center text-[var(--ed-on-surface-variant)] active:bg-[var(--ed-surface-container)]"
                            >
                                <MSym name="chevron_left" size={22} />
                            </button>
                        )}
                        <div className="verso-wordmark flex items-center gap-2.5 select-none shrink-0">
                            <span className="verso-wordmark-mark text-[13px] font-extrabold" aria-hidden="true">V</span>
                            <span className="min-w-0">
                                <span className="block text-[16px] font-bold leading-4 text-[var(--ed-on-surface)]">Verso</span>
                                <span className="block xl:hidden max-w-[30vw] truncate text-[10px] leading-4 text-[var(--ed-on-surface-variant)]">
                                    {trStr("Editando", language)} · {docTitle || trStr("Sin título", language)}
                                </span>
                            </span>
                        </div>
                        <div className="h-5 w-px bg-[var(--ed-outline-variant)] hidden xl:block"></div>
                        <div className="hidden xl:flex items-center gap-1.5 text-[12px] text-[var(--ed-on-surface-variant)] min-w-0">
                            {onCancel ? (
                                <button
                                    type="button"
                                    onClick={() => void handleExit()}
                                    title={t("editor.cancel")}
                                    className="shrink-0 px-1 py-0.5 rounded hover:bg-[var(--ed-surface-container)] hover:text-[var(--ed-primary)] transition-colors"
                                >
                                    {trStr(breadcrumbRoot || "Páginas", language)}
                                </button>
                            ) : (
                                <span className="shrink-0">{trStr(breadcrumbRoot || "Páginas", language)}</span>
                            )}
                            <MSym name="chevron_right" size={12} className="opacity-50 shrink-0" />
                            <span className="font-semibold text-[var(--ed-on-surface)] truncate max-w-[220px]">
                                {docTitle || trStr("Sin título", language)}
                            </span>
                        </div>
                    </div>

                    {/* Centro: viewports · historia · estado de guardado */}
                    <div className="hidden lg:flex items-center gap-2 xl:gap-3 shrink-0">
                        <HeaderViewportControls value={viewport} onChange={setViewport} />
                        <div className="h-5 w-px bg-[var(--ed-outline-variant)] hidden xl:block"></div>
                        <HistoryControls handle={handle} />
                        {onSave && (
                            <div className="hidden xl:block">
                                <SaveStateChip
                                    saving={saving}
                                    hasChanges={hasChanges}
                                    savedAt={savedAt}
                                    wasAuto={lastSaveWasAuto}
                                    status={status}
                                />
                            </div>
                        )}
                        {/* Colaboración en vivo (F8.4): estado del canal + avatares + avisos.
                            Con la sala apagada no pinta NADA (el editor se ve igual que siempre). */}
                        <CollabPresence
                            status={collab.status}
                            self={collab.self}
                            members={collab.members}
                            notice={visibleNotice}
                            onDismissNotice={() => setDismissedNoticeAt(collab.notice?.at ?? 0)}
                        />

                        {/* Presencia (W09): chip de aviso — alguien más tiene este registro abierto. */}
                        {!collabLive && coEditors.length > 0 && (
                            <span
                                role="status"
                                className="hidden lg:flex items-center gap-1.5 text-[11px] font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-full px-2.5 py-1 select-none"
                                title={coEditors.map((e) => e.name).join(", ")}
                            >
                                <MSym name="person" size={14} fill />
                                <span className="truncate max-w-[180px]">
                                    {coEditors.map((e) => e.name).join(", ")}{" "}
                                    {trStr(coEditors.length === 1 ? "también está editando" : "también están editando", language)}
                                </span>
                            </span>
                        )}
                    </div>

                    {/* Derecha: insertar · replay · guías · propiedades · estado · preview · guardar · avatar */}
                    <div className="flex items-center justify-end gap-1.5 xl:gap-2 min-w-0 shrink-0">
                        <button
                            type="button"
                            onClick={() => setCmdkOpen(true)}
                            title={trStr("Insertar bloque (Ctrl/⌘ + K)", language)}
                            className="hidden xl:flex items-center gap-2 h-9 px-3 rounded-xl border border-[var(--ed-outline-variant)] bg-[var(--ed-surface-container-lowest)] text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container)] transition-colors"
                        >
                            <MSym name="search" size={14} />
                            <span className="text-[11px]">{trStr("Insertar", language)}</span>
                            <kbd
                                className="text-[9px] text-[var(--ed-on-surface-variant)] bg-[var(--ed-surface-container)] rounded px-1 py-0.5 leading-none"
                                style={{ fontFamily: "var(--ed-font-family-monospaced)" }}
                            >⌘K</kbd>
                        </button>

                        <button
                            type="button"
                            onClick={() => {
                                if (frameDoc) replayAnimations(frameDoc);
                            }}
                            title={trStr("Reproducir las animaciones de entrada", language)}
                            className="hidden xl:flex verso-icon-button w-9 h-9 rounded-lg items-center justify-center text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container)] transition-colors"
                        >
                            <MSym name="play_arrow" size={18} />
                        </button>

                        {/* Guías (W06/W56): contornos + medidas del seleccionado (canvasGuides
                            compartido re-apuntado a data-wjs-block-id — VersoGuidesController). */}
                        <button
                            type="button"
                            onClick={() => setGuidesOn(!guidesOn)}
                            className={`hidden xl:flex verso-icon-button w-9 h-9 rounded-lg items-center justify-center transition-colors ${guidesOn ? "bg-[var(--ed-primary-container)] text-[var(--ed-on-primary-container)]" : "text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container)]"}`}
                            title={trStr("Guías y contornos", language)}
                            aria-pressed={guidesOn}
                        >
                            <MSym name="grid_view" size={16} />
                        </button>

                        <button
                            type="button"
                            onClick={() => setShowProperties(!showProperties)}
                            className={`hidden xl:flex verso-icon-button w-9 h-9 rounded-lg items-center justify-center transition-colors ${showProperties ? "bg-[var(--ed-primary-container)] text-[var(--ed-on-primary-container)]" : "text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container)]"}`}
                            title={showProperties ? t("editor.hideProperties") : t("editor.showProperties")}
                        >
                            <MSym name="tune" size={18} />
                        </button>

                        {/* Estado desde xl (antes 2xl): en un portátil de 1280-1535 px no había forma de
                            pasar un borrador a publicado ni de programarlo. */}
                        {onStatusChange && (
                            <div className="hidden xl:block" title={trStr("Estado de publicación", language)}>
                                <ModernSelect
                                    value={status}
                                    onChange={(e) => onStatusChange(e.target.value)}
                                    options={[
                                        { value: "draft", label: t("editor.status.draft") },
                                        { value: "publish", label: t("editor.status.publish") },
                                        { value: "pending", label: t("editor.status.pending") },
                                        // La programación solo se ofrece cuando el host sabe armar el
                                        // payload (posts/pages pasan onScheduleDateChange).
                                        ...(onScheduleDateChange
                                            ? [{ value: "future", label: t("editor.status.future") }]
                                            : []),
                                    ]}
                                    placeholder={trStr("Select an option", language)}
                                    aria-label={trStr("Estado de publicación", language)}
                                    className="!h-9 !py-1 !px-2.5 !bg-[var(--ed-surface-container)] !border-[var(--ed-outline-variant)] !rounded-lg !text-[11px] min-w-[108px]"
                                />
                            </div>
                        )}

                        {/* Fecha del registro. Visible SIEMPRE que la haya (ver
                            shouldShowPostDateField): esconderla salvo en 'future' dejaba al autor sin
                            ver el post_date futuro huérfano que le reprogramaba la entrada al pulsar
                            Publicar. El `min` sólo se impone al PROGRAMAR — una entrada publicada
                            tiene por fuerza una fecha pasada y marcarla inválida sería absurdo. */}
                        {onStatusChange && shouldShowPostDateField({ canSchedule: !!onScheduleDateChange, status, scheduleDate }) && (
                            // The admin's own calendar (components/ui/DatePicker), in the editor's palette; the value
                            // stays the datetime-local string the save path already sends.
                            <div className="hidden xl:block w-[188px]">
                            <DateTimePicker
                                value={scheduleDate}
                                min={status === SCHEDULED_STATUS ? toLocalInputValue(new Date()) : undefined}
                                onChange={(v) => onScheduleDateChange!(v)}
                                clearable={false}
                                title={status === SCHEDULED_STATUS
                                    ? trStr("Fecha y hora de publicación programada", language)
                                    : trStr("Fecha de publicación de la entrada", language)}
                                ariaLabel={status === SCHEDULED_STATUS
                                    ? trStr("Fecha y hora de publicación programada", language)
                                    : trStr("Fecha de publicación de la entrada", language)}
                                className="h-9 px-2.5 py-0 rounded-lg text-[11px]"
                            />
                            </div>
                        )}

                        {previewSlug && (
                            <button
                                type="button"
                                onClick={handlePreview}
                                disabled={saving}
                                title={trStr("Vista previa en el sitio real (los borradores solo los ves tú)", language)}
                                className="hidden xl:block h-9 px-3.5 rounded-xl text-[12px] font-semibold text-[var(--ed-on-surface)] border border-[var(--ed-outline-variant)] bg-[var(--ed-surface-container-lowest)] hover:bg-[var(--ed-surface-container)] active:scale-[0.98] duration-150 transition disabled:opacity-50"
                            >
                                {trStr("Vista Previa", language)}
                            </button>
                        )}

                        {/* MÁS OPCIONES (móvil y tableta): lo que el header de escritorio pinta suelto. */}
                        <div ref={moreRef} className="relative xl:hidden" data-verso-more="">
                            <button
                                type="button"
                                onClick={() => setMoreOpen((o) => !o)}
                                aria-haspopup="dialog"
                                aria-expanded={moreOpen}
                                aria-controls="verso-more-panel"
                                aria-label={trStr("Más opciones", language)}
                                title={trStr("Más opciones", language)}
                                className="verso-icon-button w-11 h-11 shrink-0 rounded-xl flex items-center justify-center text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container)] aria-expanded:bg-[var(--ed-surface-container)]"
                            >
                                <MSym name="more_vert" size={20} />
                            </button>
                            {moreOpen && (
                                <div
                                    id="verso-more-panel"
                                    role="dialog"
                                    aria-label={trStr("Más opciones", language)}
                                    className="verso-panel fixed right-2 top-[calc(var(--ed-header-height)+0.5rem)] z-[60] w-[min(20rem,calc(100vw-1rem))] max-h-[calc(100dvh-var(--ed-header-height)-var(--ed-mobile-nav-height)-1rem)] overflow-y-auto rounded-2xl border border-[var(--ed-outline-variant)] bg-[var(--ed-surface-container-lowest)] shadow-xl p-3 flex flex-col gap-3"
                                >
                                    <div className="flex items-center justify-between gap-2 lg:hidden">
                                        <span className="text-[12px] font-semibold text-[var(--ed-on-surface)]">{trStr("Historial", language)}</span>
                                        <HistoryControls handle={handle} />
                                    </div>
                                    {onStatusChange && (
                                        <label className="flex flex-col gap-1 text-[12px] font-semibold text-[var(--ed-on-surface)]">
                                            {trStr("Estado de publicación", language)}
                                            <select
                                                value={status}
                                                onChange={(e) => onStatusChange(e.target.value)}
                                                className="h-11 px-3 rounded-lg border border-[var(--ed-outline-variant)] bg-[var(--ed-surface-container)] text-[13px] font-normal text-[var(--ed-on-surface)]"
                                            >
                                                <option value="draft">{t("editor.status.draft")}</option>
                                                <option value="publish">{t("editor.status.publish")}</option>
                                                <option value="pending">{t("editor.status.pending")}</option>
                                                {onScheduleDateChange && <option value="future">{t("editor.status.future")}</option>}
                                            </select>
                                        </label>
                                    )}
                                    {onStatusChange && shouldShowPostDateField({ canSchedule: !!onScheduleDateChange, status, scheduleDate }) && (
                                        <label className="flex flex-col gap-1 text-[12px] font-semibold text-[var(--ed-on-surface)]">
                                            {status === SCHEDULED_STATUS
                                                ? trStr("Fecha y hora de publicación programada", language)
                                                : trStr("Fecha de publicación de la entrada", language)}
                                            <DateTimePicker
                                                value={scheduleDate}
                                                min={status === SCHEDULED_STATUS ? toLocalInputValue(new Date()) : undefined}
                                                onChange={(v) => onScheduleDateChange!(v)}
                                                clearable={false}
                                                ariaLabel={status === SCHEDULED_STATUS
                                                    ? trStr("Fecha y hora de publicación programada", language)
                                                    : trStr("Fecha de publicación de la entrada", language)}
                                                className="h-11 px-3 py-0 rounded-lg text-[13px] font-normal"
                                            />
                                        </label>
                                    )}
                                    <div className="flex flex-col gap-1">
                                        {previewSlug && (
                                            <button type="button" onClick={() => { setMoreOpen(false); handlePreview(); }} disabled={saving} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)] disabled:opacity-50">
                                                <MSym name="visibility" size={18} /> {trStr("Vista Previa", language)}
                                            </button>
                                        )}
                                        <button type="button" onClick={() => { if (frameDoc) replayAnimations(frameDoc); }} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)]">
                                            <MSym name="play_arrow" size={18} /> {trStr("Reproducir las animaciones de entrada", language)}
                                        </button>
                                        {/* Lo que en escritorio vive en el rail izquierdo y no tiene pestaña en la barra inferior. */}
                                        <button type="button" onClick={() => { setMoreOpen(false); setRailView("patterns"); setMobileSheet("left"); }} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)]">
                                            <MSym name="dashboard_customize" size={18} /> {trStr("Plantillas", language)}
                                        </button>
                                        <button type="button" onClick={() => { setMoreOpen(false); setShowRevisions(false); setCommentsOpen(false); setA11yOpen(false); setMediaOpen(true); }} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)]">
                                            <MSym name="image" size={18} /> {trStr("Biblioteca de medios", language)}
                                        </button>
                                        {pageId && (
                                        <button type="button" onClick={() => { setMoreOpen(false); setShowRevisions(false); setA11yOpen(false); setCommentsOpen(true); }} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)]">
                                            <MSym name="forum" size={18} /> {trStr("Comentarios de revisión", language)}
                                        </button>
                                        )}
                                        {pageId && (
                                        <button type="button" onClick={() => { setMoreOpen(false); setCommentsOpen(false); setA11yOpen(false); setShowRevisions(true); }} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)]">
                                            <MSym name="history" size={18} /> {trStr("Historial de revisiones", language)}
                                        </button>
                                        )}
                                        <button type="button" onClick={() => { setMoreOpen(false); setShowRevisions(false); setCommentsOpen(false); setA11yOpen(true); runAudit(); }} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)]">
                                            <MSym name="check_circle" size={18} /> {trStr("Accesibilidad", language)}
                                        </button>
                                        <button type="button" onClick={() => { setMoreOpen(false); setCmdkOpen(true); }} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)]">
                                            <MSym name="search" size={18} /> {trStr("Buscar acciones y bloques", language)}
                                        </button>
                                        <button type="button" onClick={() => setGuidesOn(!guidesOn)} aria-pressed={guidesOn} className="min-h-11 px-3 rounded-lg flex items-center gap-2 text-left text-[13px] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container)] aria-pressed:bg-[var(--ed-primary-container)] aria-pressed:text-[var(--ed-on-primary-container)]">
                                            <MSym name="grid_view" size={18} /> {trStr("Guías y contornos", language)}
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>

                        {onSave && (
                            <button
                                type="button"
                                onClick={handleManualSave}
                                disabled={saving || (!hasChanges && state.inlineEditingId === null)}
                                aria-busy={saving}
                                className="verso-primary-button min-w-[84px] h-10 xl:h-9 px-3.5 xl:px-4 rounded-xl text-[12px] font-semibold text-white active:scale-[0.98] duration-150 transition disabled:opacity-40 disabled:shadow-none flex items-center justify-center gap-2"
                            >
                                {saving && <MSym name="sync" size={12} className="animate-spin" />}
                                {!saving && settledLabel && <MSym name="check_circle" size={14} fill />}
                                {settledLabel
                                    ? trStr(settledLabel, language)
                                    : status === "draft"
                                        ? trStr("Guardar", language)
                                        : status === "future"
                                            ? trStr("Programar", language)
                                            : trStr("Publicar", language)}
                            </button>
                        )}

                        <div className="hidden 2xl:flex w-9 h-9 rounded-full bg-[var(--ed-primary-container)] text-[var(--ed-on-primary-container)] items-center justify-center shrink-0 border border-[var(--ed-outline-variant)]">
                            <MSym name="person" size={16} fill />
                        </div>
                    </div>
                </header>

                {/* ÁREA DE CONTENIDO */}
                <div className="verso-workspace relative flex-1 w-full overflow-hidden flex flex-col min-h-0 xl:flex-row pb-[var(--ed-mobile-nav-height)] xl:pb-0">
                    {mobileSheet && (
                        <button
                            type="button"
                            className="verso-sheet-scrim xl:hidden"
                            onClick={() => setMobileSheet(null)}
                            aria-label={t("common.close")}
                        />
                    )}
                    {/* RAIL — 64px (blueprint §a), COMPLETO (ola 4): Bloques/Estructura/Plantillas,
                        Recursos (media), Notas (comentarios), Historial (revisiones), Ajustes. */}
                    <nav className="verso-rail hidden xl:flex w-[72px] shrink-0 flex-col items-center py-3 gap-1.5 z-30" aria-label={trStr("Herramientas del editor", language)}>
                        {railItems.map((item) => {
                            const active = showSidebar && railView === item.id;
                            return (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => {
                                        if (showSidebar && railView === item.id) setShowSidebar(false);
                                        else {
                                            setRailView(item.id);
                                            setShowSidebar(true);
                                        }
                                    }}
                                    title={item.label}
                                    aria-pressed={active}
                                    className={`verso-rail-button w-12 h-12 rounded-xl flex flex-col items-center justify-center gap-1 transition-colors ${active
                                        ? "bg-[var(--ed-primary-container)] text-[var(--ed-on-primary-container)]"
                                        : "text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container-high)]"}`}
                                >
                                    <MSym name={item.icon} size={20} fill={active} />
                                    <span className="text-[9px] leading-none">{item.label}</span>
                                </button>
                            );
                        })}

                        {/* Recursos (W22): abre la biblioteca — elegir inserta un bloque Image. */}
                        <button
                            type="button"
                            onClick={() => {
                                setShowRevisions(false);
                                setCommentsOpen(false);
                                setA11yOpen(false);
                                setMediaOpen(true);
                            }}
                            title={trStr("Biblioteca de medios", language)}
                            className="verso-rail-button w-12 h-12 rounded-xl flex flex-col items-center justify-center gap-1 text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container-high)] transition-colors"
                        >
                            <MSym name="image" size={20} />
                            <span className="text-[9px] leading-none">{trStr("Recursos", language)}</span>
                        </button>

                        <div className="mt-auto flex flex-col items-center gap-1">
                            {pageId && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setShowRevisions(false);
                                        setA11yOpen(false);
                                        setCommentsOpen((open) => !open);
                                    }}
                                    title={trStr("Comentarios de revisión", language)}
                                    aria-pressed={commentsOpen}
                                    className={`verso-rail-button w-12 h-12 rounded-xl flex flex-col items-center justify-center gap-1 transition-colors ${commentsOpen
                                        ? "bg-[var(--ed-primary-container)] text-[var(--ed-on-primary-container)]"
                                        : "text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container-high)]"}`}
                                >
                                    <MSym name="forum" size={20} fill={commentsOpen} />
                                    <span className="text-[9px] leading-none">{trStr("Notas", language)}</span>
                                </button>
                            )}
                            {pageId && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setCommentsOpen(false);
                                        setA11yOpen(false);
                                        setShowRevisions((open) => !open);
                                    }}
                                    title={t('editor.revisionHistory')}
                                    aria-pressed={showRevisions}
                                    className={`verso-rail-button w-12 h-12 rounded-xl flex flex-col items-center justify-center gap-1 transition-colors ${showRevisions
                                        ? "bg-[var(--ed-primary-container)] text-[var(--ed-on-primary-container)]"
                                        : "text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container-high)]"}`}
                                >
                                    <MSym name="history" size={20} fill={showRevisions} />
                                    <span className="text-[9px] leading-none">{trStr("Historial", language)}</span>
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => {
                                    // Deselecciona → el panel derecho cae a los campos ROOT (ajustes).
                                    handle.select(null);
                                    setShowProperties(true);
                                }}
                                title={trStr("Ajustes de página", language)}
                                className="verso-rail-button w-12 h-12 rounded-xl flex flex-col items-center justify-center gap-1 text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container-high)] transition-colors"
                            >
                                <MSym name="settings" size={20} />
                                <span className="text-[9px] leading-none">{trStr("Ajustes", language)}</span>
                            </button>
                        </div>
                    </nav>

                    {/* PANEL IZQUIERDO — 280px docked / sheet móvil; `inert` al colapsar */}
                    <div
                        inert={!showSidebar && mobileSheet !== "left"}
                        className={`verso-panel verso-sheet verso-sheet-left flex-col border-r border-[var(--ed-outline-variant)] xl:transition-[width,opacity] duration-200 ease-in-out ${mobileSheet === "left" ? "flex" : "hidden"} xl:flex xl:static xl:inset-auto xl:z-30 ${showSidebar ? "xl:w-[296px] xl:opacity-100" : "xl:w-0 xl:opacity-0 xl:overflow-hidden"}`}
                    >
                        <div className="h-12 shrink-0 px-4 flex items-center justify-between bg-[var(--ed-surface-container-lowest)] border-b border-[var(--ed-outline-variant)]">
                            <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--ed-on-surface-variant)]">
                                {railView === "blocks" ? trStr("Bloques", language)
                                    : railView === "patterns" ? trStr("Plantillas", language)
                                    : t("editor.panel.structure")}
                            </span>
                            <button
                                type="button"
                                onClick={() => {
                                    if (isCompact()) setMobileSheet(null);
                                    else setShowSidebar(false);
                                }}
                                title={t("editor.hideSidebar")}
                                className="verso-icon-button w-9 h-9 rounded-lg flex items-center justify-center text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container-high)] transition-colors"
                            >
                                <MSym name="chevron_left" size={18} className="hidden xl:block" />
                                <MSym name="close" size={18} className="xl:hidden" />
                            </button>
                        </div>

                        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden custom-scrollbar">
                            {railView === "outline" ? (
                                <div className="p-3">
                                    <OutlineTree handle={handle} registry={registry} />
                                </div>
                            ) : railView === "patterns" ? (
                                /* Patrones (W27): built-in compartidos + patrones de usuario cross-editor. */
                                <PatternsPanel handle={handle} registry={registry} />
                            ) : (
                                <BlockPalette
                                    registry={registry}
                                    onInsert={(type) => {
                                        insertType(type);
                                        if (mobileSheet === "left") setMobileSheet(null);
                                    }}
                                />
                            )}
                        </div>
                    </div>

                    {/* COLUMNA CENTRAL — canvas arriba, dock de MOVIMIENTO abajo (interacciones +
                        animación de entrada, con el ancho que el timeline necesita). El área de
                        medida del canvas (`areaRef`) es el hijo flexible: abrir o plegar el dock
                        re-mide y re-escala la tarjeta solo. */}
                    <main
                        id="verso-canvas"
                        tabIndex={-1}
                        inert={mobileSheet !== null || modalSurfaceOpen}
                        className="flex-1 min-w-0 h-full min-h-0 flex flex-col outline-none"
                        aria-label={trStr("Lienzo del editor", language)}
                    >
                    {/* CANVAS — retícula de puntos + tarjeta/bisel a ancho real de dispositivo,
                        escalado a caber (piel exacta del PreviewFrame actual). */}
                    <div ref={areaRef} className="verso-canvas-area flex-1 relative overflow-hidden min-h-0">
                        <div className="absolute inset-0 flex items-start justify-center" style={{ padding: PAD }}>
                            <div
                                className={`verso-device-frame relative z-10 bg-white overflow-hidden shrink-0 ${isNarrow ? "rounded-2xl border border-[var(--ed-outline-variant)]" : isDesktop ? "rounded-lg border border-[var(--ed-outline-variant)]" : "rounded-[2rem] ring-[7px] ring-gray-900"}`}
                                style={{ width: frameW * scale, height: availH }}
                            >
                                <div
                                    className="absolute top-0 left-0 origin-top-left"
                                    style={{ width: frameW, height: innerH, transform: scale === 1 ? "none" : `scale(${scale})` }}
                                >
                                    {/* iframe + overlay HERMANOS en el contenedor transformado: comparten
                                        sistema de coordenadas y el navegador los escala juntos (contrato
                                        de viewport.ts, verificado en el lab). */}
                                    <div className="relative w-full h-full">
                                        <FrameController
                                            onFrameReady={onFrameReady}
                                            overlay={
                                                <>
                                                    <OverlayLayer
                                                        handle={handle}
                                                        registry={registry}
                                                        geometry={geometry}
                                                        frameDocument={frameDoc}
                                                        remoteSelections={remoteSels}
                                                    />
                                                    <DnDDriver
                                                        handle={handle}
                                                        registry={registry}
                                                        geometry={geometry}
                                                        frameDocument={frameDoc}
                                                    />
                                                </>
                                            }
                                        >
                                            {/* Plantilla del tema (W30): el slot raíz del editor ES el
                                                hueco PageContent — DISPLAY-ONLY, degrada a hijos sin
                                                envolver si el tema no trae plantilla. */}
                                            {/* Paridad WYSIWYG con el canvas legacy (StablePuckRoot): el
                                                contenido se compone dentro del CHROME real del sitio
                                                (header/menú/footer + contenedor del layout público) vía
                                                PublicLayoutShell SIN props — mismo modo preview que el
                                                editor actual (chrome con fetch cliente, display-only,
                                                jamás entra en _puck_data). Sin esto el canvas no enseñaba
                                                header/footer y los espaciados del contenedor público
                                                divergían (defecto reportado por el usuario). */}
                                            <CanvasPublicShell>
                                                <VersoThemeTemplate handle={handle} kind={templateKind} postType={templatePostType}>
                                                    <EditorRenderer
                                                        handle={handle}
                                                        registry={registry}
                                                        componentMap={componentMap}
                                                        onBlockElement={onBlockElement}
                                                        editorChrome
                                                        collabLive={collabLive}
                                                    />
                                                </VersoThemeTemplate>
                                            </CanvasPublicShell>
                                        </FrameController>
                                    </div>
                                </div>

                                {/* Estado vacío (W19): CTA abre la paleta ⌘K (paridad legacy, ya real)
                                    + los 3 patrones rápidos (PATTERNS.slice(0,3), un undo cada uno) */}
                                {emptyCanvas && (
                                    <div className="absolute inset-0 z-30 flex items-center justify-center p-6 pointer-events-none">
                                        <div className="text-center max-w-md pointer-events-none bg-[var(--ed-surface-container-lowest)]/95 backdrop-blur-xl rounded-[24px] border border-[var(--ed-outline-variant)] shadow-2xl p-6 sm:p-8">
                                            <div className="w-20 h-20 mx-auto rounded-2xl bg-[var(--ed-primary-container)] border border-[var(--ed-outline-variant)] flex items-center justify-center mb-5 shadow-sm">
                                                <MSym name="space_dashboard" size={38} className="text-[var(--ed-on-primary-container)]" />
                                            </div>
                                            <h3 className="text-[18px] font-semibold tracking-tight text-[var(--ed-on-surface)] mb-2">{trStr("Comienza tu diseño", language)}</h3>
                                            <p className="text-[14px] text-[var(--ed-on-surface-variant)] mb-6">{trStr("Tu lienzo está listo. Añade el primer bloque para empezar a construir tu visión.", language)}</p>
                                            <button
                                                type="button"
                                                onClick={() => setCmdkOpen(true)}
                                                className="verso-primary-button pointer-events-auto inline-flex items-center gap-2 min-h-11 px-5 py-2.5 rounded-xl text-white text-[12px] font-semibold transition-all active:scale-[0.98]"
                                            >
                                                <MSym name="add_circle" size={20} />
                                                {trStr("Añadir primer bloque", language)}
                                            </button>
                                            <div className="flex flex-wrap justify-center gap-2 mt-5">
                                                {PATTERNS.slice(0, 3).map((p) => (
                                                    <button
                                                        key={p.id}
                                                        type="button"
                                                        onClick={() => insertVersoPattern(handle, registry, p, language)}
                                                        className="pointer-events-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--ed-surface-container-lowest)] border border-[var(--ed-outline-variant)] hover:border-[var(--ed-primary)] text-[11px] font-semibold text-[var(--ed-on-surface-variant)] hover:text-[var(--ed-primary)] transition"
                                                    >
                                                        {trStr(p.name, language)}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>

                    {/* DOCK DE MOVIMIENTO — interacciones y animación de entrada, en su panel. */}
                    <IxDock handle={handle} registry={registry} />
                    </main>

                    {/* PANEL DERECHO — propiedades (docked 320px / sheet móvil). El provider entrega
                        el handle a los controles de campo custom que necesitan leer el nodo
                        seleccionado (p.ej. el editor de elementos del menú de NavMenu). */}
                    {(showProperties || mobileSheet === "right") && (
                        <VersoPanelHandleContext.Provider value={handle}>
                            <PropertiesPanel
                                handle={handle}
                                registry={registry}
                                rootFields={rootFields}
                                renderExternalPicker={renderExternalPicker}
                                docLabel={templateKind === "single" ? "Entrada" : "Página"}
                                onClose={() => {
                                    if (isCompact()) setMobileSheet(null);
                                    else setShowProperties(false);
                                }}
                                mobileOpen={mobileSheet === "right"}
                            />
                        </VersoPanelHandleContext.Provider>
                    )}
                </div>

                {/* Navegación compacta — móvil y tableta; máximo cuatro destinos de primer nivel. */}
                <nav className="verso-mobile-nav xl:hidden fixed inset-x-0 bottom-0 z-50 flex items-start" aria-label={trStr("Navegación del editor", language)}>
                    {([
                        { id: "blocks", icon: "add_box", label: trStr("Bloques", language), active: mobileSheet === "left" && railView !== "outline" },
                        { id: "layers", icon: "layers", label: trStr("Estructura", language), active: mobileSheet === "left" && railView === "outline" },
                        { id: "props", icon: "tune", label: trStr("Propiedades", language), active: mobileSheet === "right" && state.selection.nodeId !== null },
                        { id: "settings", icon: "settings", label: trStr("Página", language), active: mobileSheet === "right" && state.selection.nodeId === null },
                    ] as const).map((tab) => (
                        <button
                            key={tab.id}
                            type="button"
                            aria-pressed={tab.active}
                            onClick={() => {
                                if (tab.id === "blocks") {
                                    const wasOpen = mobileSheet === "left" && railView !== "outline";
                                    setRailView("blocks");
                                    setMobileSheet(wasOpen ? null : "left");
                                } else if (tab.id === "layers") {
                                    const wasOpen = mobileSheet === "left" && railView === "outline";
                                    setRailView("outline");
                                    setMobileSheet(wasOpen ? null : "left");
                                } else if (tab.id === "props") {
                                    setMobileSheet(mobileSheet === "right" ? null : "right");
                                } else {
                                    handle.select(null);
                                    setMobileSheet("right");
                                }
                            }}
                            className="verso-mobile-tab flex-1 flex flex-col items-center justify-center gap-0.5 px-1"
                        >
                            <span className={`verso-mobile-tab-indicator w-11 h-7 rounded-lg flex items-center justify-center ${tab.active ? "bg-[var(--ed-primary-container)] text-[var(--ed-on-primary-container)]" : "text-[var(--ed-on-surface-variant)]"}`}>
                                <MSym name={tab.icon} size={18} fill={tab.active} />
                            </span>
                            <span className={`text-[10px] leading-none ${tab.active ? "text-[var(--ed-primary)] font-semibold" : "text-[var(--ed-on-surface-variant)]"}`}>
                                {tab.label}
                            </span>
                        </button>
                    ))}
                </nav>

                {/* FAB MÓVIL — insertar (oculto con sheet abierto) */}
                {!mobileSheet && (
                    <button
                        type="button"
                        onClick={() => setCmdkOpen(true)}
                        title={trStr("Insertar bloque (Ctrl/⌘ + K)", language)}
                        aria-label={trStr("Insertar bloque", language)}
                        className="verso-primary-button xl:hidden fixed right-4 bottom-[calc(var(--ed-mobile-nav-height)+12px)] z-40 w-12 h-12 rounded-2xl text-white flex items-center justify-center active:scale-[0.98] transition"
                    >
                        <MSym name="add" size={24} />
                    </button>
                )}

                {/* Guías del canvas (W06/W56) — contornos + medidas, siguen a la selección */}
                <VersoGuidesController handle={handle} frameDoc={frameDoc} enabled={guidesOn} />

                {/* Drawer de accesibilidad (W20/W25) — misma piel que el legacy (340px, z-90) */}
                {a11yOpen && (
                    <>
                    <div className="verso-overlay-scrim" aria-hidden="true" onMouseDown={() => setA11yOpen(false)} />
                    <div
                        ref={a11yPanelRef}
                        tabIndex={-1}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="verso-a11y-title"
                        className="verso-panel verso-drawer fixed top-[var(--ed-header-height)] bottom-[var(--ed-mobile-nav-height)] xl:bottom-0 right-0 w-full sm:w-[380px] border-l border-[var(--ed-outline-variant)] flex flex-col outline-none"
                    >
                        <div className="shrink-0 h-12 px-4 flex items-center justify-between bg-[var(--ed-surface-container-lowest)] border-b border-[var(--ed-outline-variant)]">
                            <span id="verso-a11y-title" className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ed-on-surface-variant)]">
                                {trStr("Accesibilidad", language)}
                            </span>
                            <button
                                type="button"
                                onClick={() => setA11yOpen(false)}
                                aria-label={t("common.close")}
                                className="verso-icon-button w-9 h-9 rounded-lg flex items-center justify-center text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container-high)] transition-colors"
                            >
                                <MSym name="close" size={16} />
                            </button>
                        </div>
                        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
                            <A11yPanel
                                issues={a11yIssues}
                                running={a11yRunning}
                                onRefresh={runAudit}
                                onSelect={selectBlockById}
                            />
                        </div>
                    </div>
                    </>
                )}

                {/* Biblioteca de medios (W22, "Recursos"): elegir inserta un bloque Image al final. */}
                <MediaPickerModal isOpen={mediaOpen} onClose={() => setMediaOpen(false)} onSelect={insertMediaItem} />

                {/* Historial de revisiones (W23) — sidebar reutilizado, agnóstico del motor */}
                {pageId && (
                    <RevisionsSidebar
                        postId={pageId}
                        isOpen={showRevisions}
                        onClose={() => setShowRevisions(false)}
                        onRestore={handleRestore}
                    />
                )}

                {/* Notas de revisión (W24) — hilo editorial interno, meta de UNA clave, jamás público */}
                {pageId && (
                    <ReviewComments postId={pageId} isOpen={commentsOpen} onClose={() => setCommentsOpen(false)} />
                )}

                {/* Drag hint pill (solo durante un drag vivo — W07) */}
                {isDragging && (
                    <div className="fixed bottom-[calc(var(--ed-mobile-nav-height)+16px)] xl:bottom-6 left-1/2 -translate-x-1/2 z-[70] pointer-events-none bg-[var(--ed-inverse-surface)] text-[var(--ed-inverse-on-surface)] px-4 py-2 rounded-full shadow-xl flex items-center gap-2">
                        <MSym name="info" size={18} />
                        <span className="text-[12px]">{trStr("Arrastra a una zona iluminada para añadir el bloque", language)}</span>
                    </div>
                )}

                {/* Toast — pill oscura, 4s, desplazada si el panel derecho está abierto (W11) */}
                {toastMsg && (
                    <div
                        className="fixed bottom-[calc(var(--ed-mobile-nav-height)+12px)] xl:bottom-4 right-4 xl:right-[var(--toast-right)] z-[80] max-w-[calc(100vw-2rem)] bg-[var(--ed-inverse-surface)] text-[var(--ed-inverse-on-surface)] pl-3 pr-2 py-2.5 rounded-xl shadow-xl flex items-center gap-2.5"
                        style={{ "--toast-right": showProperties ? "344px" : "16px" } as React.CSSProperties}
                        role="status"
                    >
                        <MSym name="check_circle" size={20} fill className="text-[var(--ed-success)]" />
                        <span className="text-[13px] font-medium">{toastMsg}</span>
                        <button
                            type="button"
                            aria-label={t("common.close")}
                            onClick={() => setToastMsg(null)}
                            className="p-1 rounded hover:bg-white/10 transition-colors"
                        >
                            <MSym name="close" size={16} />
                        </button>
                    </div>
                )}

            </div>
        </div>
    );
}
