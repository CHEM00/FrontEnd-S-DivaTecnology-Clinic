// Errores dentro del pie de un FormModal. Un aviso aparte queda DEBAJO del formulario
// (el modal vive en una capa superior), así que el error se muestra en el propio modal,
// junto a los botones: el pie siempre está a la vista aunque el cuerpo tenga scroll.

const ERROR_SELECTOR = "[data-form-error]";
const ERROR_TEXT_SELECTOR = "[data-form-error-text]";

function errorBoxOf(modal: Element | null): HTMLElement | null {
    return modal?.querySelector<HTMLElement>(ERROR_SELECTOR) ?? null;
}

/**
 * Muestra `message` en el pie del FormModal `modalId`. Devuelve false si el modal no está
 * abierto (p. ej. ya se cerró): ahí quien llama debe avisar por otra vía.
 */
export function showFormModalError(modalId: string, message: string): boolean {
    const modal = document.getElementById(modalId);
    const box = errorBoxOf(modal);
    const text = box?.querySelector<HTMLElement>(ERROR_TEXT_SELECTOR);
    if (!modal || modal.classList.contains("hidden") || !box || !text) return false;
    text.textContent = message;
    box.classList.remove("hidden");
    return true;
}

export function clearFormModalError(modalId: string): void {
    errorBoxOf(document.getElementById(modalId))?.classList.add("hidden");
}

// En cuanto la persona corrige algo, el error anterior ya no aplica.
function clearOnEdit(event: Event): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    errorBoxOf(target.closest('[role="dialog"]'))?.classList.add("hidden");
}

export function installFormModalErrors(): void {
    window.mostrarErrorFormulario = showFormModalError;
    window.limpiarErrorFormulario = clearFormModalError;
    document.addEventListener("input", clearOnEdit);
    document.addEventListener("change", clearOnEdit);
}
