"use client";

/**
 * /verify-email — el destino del enlace que el registro envía por correo.
 *
 * Pantalla de un solo acto: al montar lee `uid` y `token` de la query, los manda a
 * POST /auth/verify-email y enseña el resultado. Toda la decisión (validar la query, clasificar el
 * fallo, elegir la copia) vive en `./verifyLink`, que es lo que se prueba; aquí solo queda el
 * efecto y el pintado.
 *
 * EL POST SE HACE UNA SOLA VEZ. El token es de un solo uso: si el efecto se disparase dos veces —y
 * en modo estricto de React se dispara dos veces— el primero verificaría y el SEGUNDO recibiría el
 * 400 de «token ya consumido», así que la pantalla acabaría diciendo «enlace inválido» justo
 * después de haber verificado bien. El `startedRef` es lo que impide ese estado imposible.
 */

import { useEffect, useMemo, useRef, useState, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { authApi } from "@/lib/api";
import { useI18n } from "@/contexts/I18nContext";
import { Button } from "@/components/ui";
import { registerTranslations } from "@/lib/i18n";
import {
    verifyCopy,
    classifyVerifyFailure,
    markVerifiedHere,
    parseVerifyLink,
    wasVerifiedHere,
    type VerifyStatus,
    type VerifyTone,
} from "./verifyLink";

// Confirming a change of one's own address (`?change=email`, core/email-change in the backend).
registerTranslations({
    es: {
        "verify.changed.title": "Correo cambiado",
        "verify.changed.body": "Tu cuenta usa ahora esta dirección de correo. La anterior ya no sirve para recuperar la contraseña.",
        "verify.changeUnavailable.title": "No se pudo cambiar el correo",
        "verify.changeUnavailable.body": "Esa dirección ya no se puede usar en esta cuenta. Vuelve a pedir el cambio desde «Mi cuenta» con otra dirección.",
    },
    en: {
        "verify.changed.title": "Email changed",
        "verify.changed.body": "Your account now uses this email address. The previous one no longer recovers the password.",
        "verify.changeUnavailable.title": "The email could not be changed",
        "verify.changeUnavailable.body": "That address can no longer be used for this account. Ask for the change again from My account with another address.",
    },
    pt: {
        "verify.changed.title": "E-mail alterado",
        "verify.changed.body": "Sua conta agora usa este endereço de e-mail. O anterior não recupera mais a senha.",
        "verify.changeUnavailable.title": "Não foi possível alterar o e-mail",
        "verify.changeUnavailable.body": "Esse endereço não pode mais ser usado nesta conta. Peça a alteração de novo em Minha conta com outro endereço.",
    },
});

/** Color del icono por tono. Mismo lenguaje visual que /reset-password. */
const TONE_CLASS: Record<VerifyTone, string> = {
    busy: "text-blue-500",
    ok: "text-green-500",
    warn: "text-amber-500",
    error: "text-red-500",
};

function VerifyEmailInner() {
    const router = useRouter();
    const { t } = useI18n();
    const params = useSearchParams();
    // La lista blanca se aplica en el render, no en el efecto: un enlace mal formado es un estado
    // INICIAL («enlace incompleto»), no algo que descubramos después de pintar otra cosa.
    const link = useMemo(() => parseVerifyLink(params.get("uid"), params.get("token")), [params]);
    // A link that confirms a change of one's own address always carries the account id.
    const isEmailChange = params.get("change") === "email";
    const [status, setStatus] = useState<VerifyStatus>(() => (link ? "verifying" : "missing"));
    // Guarda contra la doble invocación del efecto en modo estricto: el token es de un solo uso.
    const startedRef = useRef(false);

    useEffect(() => {
        if (!link || startedRef.current) return;
        startedRef.current = true;

        const store = typeof window !== "undefined" ? window.sessionStorage : null;
        let active = true;
        // Si este navegador ya confirmó esta cuenta no se vuelve a llamar: el token es de un solo uso
        // y el segundo intento devolvería un 400 que se leería como «tu enlace no vale».
        const settle: Promise<VerifyStatus> = isEmailChange
            ? (link.uid === null
                ? Promise.resolve<VerifyStatus>("missing")
                : authApi.confirmEmailChange({ uid: link.uid, token: link.token }).then(
                      (): VerifyStatus => "changed",
                      (err): VerifyStatus => classifyVerifyFailure(err)
                  ))
            : wasVerifiedHere(link, store)
            ? Promise.resolve<VerifyStatus>("already")
            // A current link sends the token alone; a legacy one, the uid it carried as well.
            : authApi.verifyEmail(link.uid !== null ? { uid: link.uid, token: link.token } : { token: link.token }).then(
                  (): VerifyStatus => {
                      markVerifiedHere(link, store);
                      return "success";
                  },
                  (err): VerifyStatus => classifyVerifyFailure(err)
              );

        settle.then((next) => {
            if (active) setStatus(next);
        });
        return () => {
            active = false;
        };
    }, [link, isEmailChange]);

    const copy = verifyCopy(status, t);

    return (
        <div className="min-h-screen bg-gradient-to-br from-blue-600 to-blue-800 flex items-center justify-center p-4">
            <div className="bg-white rounded-lg shadow-xl p-8 w-full max-w-md">
                <div className="text-center mb-8">
                    <h1 className="text-3xl font-bold text-gray-800 flex items-center justify-center gap-3">
                        <i className="fa-solid fa-rocket text-blue-600"></i>
                        WordJS
                    </h1>
                    <p className="text-gray-500 mt-2">{t("verify.subtitle")}</p>
                </div>

                <div className="text-center space-y-4" role="status" aria-live="polite">
                    <i className={`fa-solid ${copy.icon} ${TONE_CLASS[copy.tone]} text-4xl`}></i>
                    <h2 className="text-lg font-semibold text-gray-800">{copy.title}</h2>
                    <p className="text-sm text-gray-600 leading-relaxed">{copy.body}</p>
                    {copy.action && (
                        <Button size="md" className="w-full" onClick={() => router.push("/login")}>
                            {copy.action}
                        </Button>
                    )}
                </div>

                <div className="mt-6 text-center">
                    <a href="/" className="text-sm text-gray-500 hover:text-blue-600">
                        &larr; {t("verify.backHome")}
                    </a>
                </div>
            </div>
        </div>
    );
}

export default function VerifyEmailPage() {
    return (
        <Suspense fallback={<div className="min-h-screen bg-gradient-to-br from-blue-600 to-blue-800" />}>
            <VerifyEmailInner />
        </Suspense>
    );
}
