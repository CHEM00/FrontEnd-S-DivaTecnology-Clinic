const MINUTOS_POR_HORA = 60;
const MINUTOS_POR_DIA = 24 * MINUTOS_POR_HORA;

const plural = (cantidad: number, singular: string, varios: string) =>
    `${cantidad} ${cantidad === 1 ? singular : varios}`;

// Duración en minutos como la diría una persona: "30 minutos", "2 horas", "1 día",
// "1 hora 30 minutos". Usa la unidad exacta más grande para no mostrar "1440 minutos".
export function formatearMinutos(minutos: number): string {
    if (minutos > 0 && minutos % MINUTOS_POR_DIA === 0) {
        return plural(minutos / MINUTOS_POR_DIA, "día", "días");
    }
    if (minutos >= MINUTOS_POR_HORA) {
        const horas = Math.floor(minutos / MINUTOS_POR_HORA);
        const resto = minutos % MINUTOS_POR_HORA;
        const textoHoras = plural(horas, "hora", "horas");
        return resto === 0 ? textoHoras : `${textoHoras} ${plural(resto, "minuto", "minutos")}`;
    }
    return plural(minutos, "minuto", "minutos");
}
