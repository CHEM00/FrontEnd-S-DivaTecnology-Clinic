// Los datos de los pacientes pueden venir del registro público: nunca se pintan como HTML.

// Para meter un dato en una plantilla HTML. Layout también lo expone como window.escapeHtml
// a los scripts en línea, que no pueden importar: por eso no depende de nada de este archivo.
export function escapeHtml(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

// Para pasar datos con define:vars; el script los lee con JSON.parse. Astro solo neutraliza
// "</script>" escrito tal cual, y el navegador también cierra el bloque con "</script/>".
// Sin ningún "<" en el texto, ningún dato puede cerrarlo.
export function toInlineJson(value: unknown): string {
    return JSON.stringify(value ?? null).replace(/</g, "\\u003c");
}
