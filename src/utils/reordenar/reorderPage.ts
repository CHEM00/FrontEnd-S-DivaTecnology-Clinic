import { connectAgendaSocket } from "../agendaSocket";
import { formatearHora } from "../hora";
import { ReorderDraft, occupiesAgenda, toMinutes, type ReorderAppointment, type ReorderDay } from "./reorderModel";

// Pantalla /reordenar (ver reorderModel.ts para las reglas). Se arma sobre el HTML de
// pages/reordenar.astro; todo texto que viene de la API entra con textContent o escapado.

const API_BASE = "/api/v1/Reordenar";
// Los apartados del enlace no llegan por el socket: se refresca la vista cada medio minuto
// mientras la pestaña está visible (también avanza la "hora actual").
const BACKGROUND_REFRESH_MS = 30_000;
// Varios eventos del socket seguidos (un reordenamiento de 5 citas) = una sola recarga.
const SOCKET_REFRESH_DEBOUNCE_MS = 400;
const TOAST_MS = 3_500;

type Range = "now" | "day";

interface ApiError {
    error?: string;
    code?: string;
    appointment_ids?: number[];
    appointment_id?: number;
}

const escapeHtml = (value: unknown): string =>
    String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const hourLabel = (hour: number): string => formatearHora(`${hour}:00`);
const rangeLabel = (a: { start_time: string; end_time: string }) => `${formatearHora(a.start_time)} – ${formatearHora(a.end_time)}`;
const clockOf = (iso: string): string => {
    const d = new Date(iso);
    return formatearHora(`${d.getHours()}:${d.getMinutes()}`);
};
const firstName = (name: string): string => name.split(" ")[0] ?? name;
const initials = (name: string): string =>
    name
        .split(" ")
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() ?? "")
        .join("");

// Color estable por fisio (el id elige uno de la paleta), con texto blanco legible.
const PHYSIO_COLORS = ["#2F5D50", "#1d4ed8", "#a16207", "#7c3aed", "#be185d", "#0f766e", "#b91c1c", "#4338ca"];
const colorOf = (physioId: number): string => PHYSIO_COLORS[physioId % PHYSIO_COLORS.length];

export function initReorderPage(root: HTMLElement): void {
    const userId = Number(root.dataset.userId);
    const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector) as T;
    const dateInput = $<HTMLInputElement>("#reorderDate");
    const list = $("#reorderList");
    const banner = $("#reorderBanner");
    const status = $("#reorderStatus");
    const toast = $("#reorderToast");
    const undoBtn = $<HTMLButtonElement>("#reorderUndo");
    const discardBtn = $<HTMLButtonElement>("#reorderDiscard");
    const reviewBtn = $<HTMLButtonElement>("#reorderReview");
    const rangeNow = $<HTMLButtonElement>("#reorderRangeNow");
    const rangeDay = $<HTMLButtonElement>("#reorderRangeDay");
    const pick = $<HTMLDialogElement>("#reorderPick");
    const review = $<HTMLDialogElement>("#reorderReviewDialog");
    const commitBtn = $<HTMLButtonElement>("#reorderCommit");

    let model: ReorderDraft | null = null;
    let range: Range = "now";
    let pickingId: number | null = null;
    let loadToken = 0;
    let toastTimer: number | undefined;
    let socketTimer: number | undefined;
    let saving = false;

    // ---------- datos ----------
    async function fetchDay(date: string): Promise<ReorderDay> {
        const res = await fetch(`${API_BASE}/${date}`);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((body as ApiError).error || "No se pudo cargar el día.");
        return body as ReorderDay;
    }

    async function load(date: string, mode: "replace" | "refresh" = "replace"): Promise<void> {
        const token = ++loadToken;
        try {
            const day = await fetchDay(date);
            if (token !== loadToken) return;
            if (mode === "refresh" && model && model.current.date === day.date) model.refresh(day);
            else {
                model = new ReorderDraft(day);
                range = day.date === day.today ? "now" : "day";
                showBanner(null);
            }
            dateInput.min = day.today;
            render();
        } catch (error) {
            if (token !== loadToken) return;
            showBanner("err", (error as Error).message);
        }
    }

    // ---------- avisos ----------
    function showBanner(kind: "ok" | "err" | "info" | null, text = ""): void {
        if (!kind) {
            banner.replaceChildren();
            return;
        }
        const styles = {
            ok: "bg-emerald-50 border-emerald-200 text-emerald-800",
            err: "bg-red-50 border-red-200 text-red-800",
            info: "bg-blue-50 border-blue-200 text-blue-800",
        }[kind];
        const icon = { ok: "fa-circle-check", err: "fa-circle-exclamation", info: "fa-circle-info" }[kind];
        banner.innerHTML = `<div class="flex items-start gap-3 rounded-2xl border px-4 py-3 ${styles}"><i class="fa-solid ${icon} mt-1" aria-hidden="true"></i><p class="m-0 text-sm sm:text-base"></p></div>`;
        (banner.querySelector("p") as HTMLElement).textContent = text;
    }

    function showToast(text: string): void {
        toast.textContent = text;
        toast.classList.remove("hidden");
        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => toast.classList.add("hidden"), TOAST_MS);
    }

    // ---------- render ----------
    function render(): void {
        if (!model) return;
        const day = model.current;
        const problems = model.problems();
        const isToday = day.date === day.today;
        rangeNow.disabled = !isToday;
        rangeNow.setAttribute("aria-pressed", String(range === "now" && isToday));
        rangeDay.setAttribute("aria-pressed", String(range === "day" || !isToday));

        const nowHour = isToday && day.now_time ? Math.floor(toMinutes(day.now_time) / 60) : 0;
        const fromHour = range === "now" && isToday ? nowHour : 0;
        const byHour = new Map<number, ReorderAppointment[]>();
        for (const a of day.appointments) {
            const hour = Math.floor(toMinutes(a.start_time) / 60);
            if (hour < fromHour) continue;
            if (!byHour.has(hour)) byHour.set(hour, []);
            byHour.get(hour)!.push(a);
        }

        if (!byHour.size) {
            list.innerHTML = `<div class="rounded-3xl border border-dashed border-[#2F5D50]/30 bg-white/70 p-8 text-center text-gray-600">
                <i class="fa-regular fa-calendar text-3xl text-[#2F5D50]/60" aria-hidden="true"></i>
                <p class="mt-3 mb-0">${range === "now" && isToday ? "No hay más citas hoy desde esta hora." : "No hay citas este día."}</p></div>`;
        } else {
            list.innerHTML = [...byHour.entries()]
                .sort(([a], [b]) => a - b)
                .map(([hour, rows]) => hourSection(hour, rows, problems))
                .join("");
        }

        const changed = model.changedAppointments().length;
        const pending = problems.size + model.stale.size;
        status.innerHTML = changed
            ? `<b class="text-base text-gray-900">${changed} ${changed === 1 ? "cambio" : "cambios"} sin guardar</b>${
                  pending ? `<span class="block text-sm text-red-700">${pending} por resolver antes de concluir</span>` : ""
              }`
            : `<span class="text-sm text-gray-600">Sin cambios. Toca el fisio de un paciente para reasignarlo.</span>`;
        undoBtn.disabled = !model.canUndo();
        discardBtn.disabled = !changed;
        reviewBtn.disabled = !changed || saving;
    }

    function hourSection(hour: number, rows: ReorderAppointment[], problems: Map<number, string>): string {
        if (!model) return "";
        const free = model.freePhysios({ start_time: `${hour}:00`, end_time: `${hour + 1}:00` });
        const holds = model.current.holds.filter((h) => Math.floor(toMinutes(h.start_time) / 60) === hour);
        const meta = [
            free.length ? `<span class="text-sm text-gray-600">Libres: ${free.map((p) => escapeHtml(firstName(p.name))).join(" · ")}</span>` : "",
            ...holds.map((h) => {
                const name = model!.physio(h.physio_id)?.name ?? "";
                return `<span class="text-sm text-amber-700"><i class="fa-solid fa-globe" aria-hidden="true"></i> ${escapeHtml(firstName(name))}: un paciente lo aparta en línea, se libera ${escapeHtml(clockOf(h.expires_at))}</span>`;
            }),
        ].join("");
        return `<section class="mb-6" aria-labelledby="reorder-h${hour}">
            <div class="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1">
                <h2 id="reorder-h${hour}" class="m-0 text-2xl font-extrabold">${escapeHtml(hourLabel(hour))}</h2>${meta}
            </div>
            <ul class="m-0 grid list-none gap-2 p-0">${rows.map((a) => row(a, problems)).join("")}</ul>
        </section>`;
    }

    function row(a: ReorderAppointment, problems: Map<number, string>): string {
        if (!model) return "";
        const physioId = model.physioOf(a.id);
        const physio = model.physio(physioId);
        const physioName = physio?.name ?? "Sin fisio";
        const changed = model.isChanged(a.id);
        const mine = physioId === userId;
        const problem = problems.get(a.id);
        const stale = model.stale.has(a.id);
        const classes = [
            "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 rounded-2xl border bg-white p-3 shadow-sm",
            mine ? "border-l-[6px] border-l-[#2F5D50]" : "",
            changed ? "bg-[#E7FFEF]" : "",
            problem ? "border-red-400" : "border-gray-200",
        ].join(" ");
        const tags: string[] = [];
        if (mine) tags.push(`<span class="rounded-full border border-[#2F5D50] px-2 py-0.5 text-xs font-semibold text-[#2F5D50]">Tu paciente</span>`);
        if (changed) {
            const before = model.physio(a.physio_id)?.name ?? "";
            tags.push(`<span class="text-xs font-semibold text-[#2F5D50]"><i class="fa-solid fa-right-left" aria-hidden="true"></i> antes con ${escapeHtml(firstName(before))}</span>`);
        } else if (a.last_change) {
            tags.push(`<span class="text-xs text-gray-500"><i class="fa-solid fa-user-pen" aria-hidden="true"></i> Movida por ${escapeHtml(a.last_change.by ?? "alguien")} · ${escapeHtml(clockOf(a.last_change.at))}</span>`);
        }
        const service = a.service ?? (a.package_session ? "Sesión de paquete" : "");
        const right = a.reassignable
            ? `<button type="button" data-pick="${a.id}" aria-haspopup="dialog" aria-label="Fisio de ${escapeHtml(a.patient.name)}: ${escapeHtml(physioName)}. Cambiar"
                  class="flex min-h-12 items-center gap-2 rounded-full border border-gray-200 bg-gray-50 py-1 pl-1 pr-3 font-semibold text-gray-800 hover:bg-gray-100 focus-visible:outline focus-visible:outline-3 focus-visible:outline-amber-500">
                  <span class="grid h-10 w-10 place-items-center rounded-full text-sm font-bold text-white" style="background:${colorOf(physioId)}">${escapeHtml(initials(physioName))}</span>
                  <span>${escapeHtml(firstName(physioName))}</span><i class="fa-solid fa-chevron-down text-xs" aria-hidden="true"></i></button>`
            : `<span class="flex items-center gap-2 pr-2 text-sm text-gray-500"><i class="fa-solid fa-check" aria-hidden="true"></i>${escapeHtml(statusLabel(a.status))} · ${escapeHtml(firstName(physioName))}</span>`;
        const problemHtml = problem
            ? `<p role="alert" class="col-span-2 m-0 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i> ${escapeHtml(problem)}</p>`
            : "";
        const staleHtml = stale
            ? `<div class="col-span-2 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i>
                Esta cita cambió mientras editabas: ahora está con ${escapeHtml(firstName(model.physio(a.physio_id)?.name ?? ""))}.
                <div class="mt-2 flex flex-wrap gap-2">
                    <button type="button" data-theirs="${a.id}" class="min-h-11 rounded-xl border border-amber-300 bg-white px-3 font-semibold">Usar el cambio nuevo</button>
                    <button type="button" data-mine="${a.id}" class="min-h-11 rounded-xl border border-amber-300 bg-white px-3 font-semibold">Mantener el mío</button>
                </div></div>`
            : "";
        return `<li class="${classes}">
            <div class="min-w-0">
                <b class="block text-base leading-tight text-gray-900">${escapeHtml(a.patient.name)}</b>
                <span class="block text-sm text-gray-600">${escapeHtml(rangeLabel(a))}${service ? ` · ${escapeHtml(service)}` : ""}</span>
                ${tags.length ? `<div class="mt-1 flex flex-wrap gap-1.5">${tags.join("")}</div>` : ""}
            </div>${right}${problemHtml}${staleHtml}</li>`;
    }

    function statusLabel(value: string): string {
        return { concluded: "Atendida", "no assisted": "No asistió" }[value] ?? (occupiesAgenda({ status: value } as ReorderAppointment) ? "Pasada" : value);
    }

    // ---------- selector de fisio ----------
    function openPicker(appointmentId: number, trigger: HTMLElement): void {
        if (!model) return;
        const a = model.appointment(appointmentId);
        pickingId = appointmentId;
        $("#reorderPickTitle").textContent = `Fisio para ${a.patient.name}`;
        $("#reorderPickSub").textContent = `${rangeLabel(a)}${a.service ? ` · ${a.service}` : ""}`;
        const current = model.physioOf(appointmentId);
        const currentName = firstName(model.physio(current)?.name ?? "");
        const options = model.current.physios
            .filter((p) => p.active || p.id === current)
            .map((p) => {
                const state = model!.optionState(appointmentId, p.id);
                let note = "Libre";
                let disabled = false;
                let icon = "";
                if (state.kind === "current") {
                    note = "Asignado ahora";
                    icon = `<i class="fa-solid fa-check text-[#2F5D50]" aria-hidden="true"></i>`;
                } else if (state.kind === "not-working") {
                    note = "No trabaja a esa hora";
                    disabled = true;
                } else if (state.kind === "inactive") {
                    note = "Ya no está activo";
                    disabled = true;
                } else if (state.kind === "held") {
                    note = `Un paciente lo aparta en línea · se libera ${clockOf(state.until)}`;
                    disabled = true;
                } else if (state.kind === "swap") {
                    const names = state.with.map((o) => o.patient.name).join(" y ");
                    note = `Con ${names} · se intercambian: ${names} ${state.with.length > 1 ? "pasarían" : "pasaría"} con ${currentName}`;
                    icon = `<i class="fa-solid fa-right-left text-blue-700" aria-hidden="true"></i>`;
                }
                return `<button type="button" data-physio="${p.id}" ${disabled ? "disabled" : ""}
                    class="grid min-h-16 w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-2xl border ${state.kind === "current" ? "border-[#2F5D50]" : "border-gray-200"} bg-gray-50 p-2 pr-3 text-left hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline focus-visible:outline-3 focus-visible:outline-amber-500">
                    <span class="grid h-10 w-10 place-items-center rounded-full text-sm font-bold text-white ${disabled ? "grayscale" : ""}" style="background:${colorOf(p.id)}">${escapeHtml(initials(p.name))}</span>
                    <span class="min-w-0"><b class="block text-gray-900">${escapeHtml(p.name)}</b><small class="block text-sm ${state.kind === "swap" ? "text-blue-800" : "text-gray-600"}">${escapeHtml(note)}</small></span>${icon}</button>`;
            })
            .join("");
        $("#reorderPickOptions").innerHTML = options;
        pick.dataset.returnFocus = trigger.dataset.pick ?? "";
        pick.showModal();
        pick.querySelector<HTMLButtonElement>("[data-physio]:not([disabled])")?.focus();
    }

    function closePicker(): void {
        pick.close();
        const id = pick.dataset.returnFocus;
        if (id) root.querySelector<HTMLElement>(`[data-pick="${id}"]`)?.focus();
    }

    function choose(physioId: number): void {
        if (!model || pickingId === null) return;
        const appointmentId = pickingId;
        const moved = model.assign(appointmentId, physioId);
        closePicker();
        const name = (id: number) => firstName(model!.physio(id)?.name ?? "");
        const a = model.appointment(appointmentId);
        const parts = [`${a.patient.name} pasa con ${name(physioId)}`, ...moved.map((m) => `${m.patient.name} pasa con ${name(model!.physioOf(m.id))}`)];
        showToast(parts.join(" · "));
        render();
    }

    // ---------- concluir ----------
    function openReview(): void {
        if (!model) return;
        const problems = model.problems().size + model.stale.size;
        const items = model.changedAppointments().map((a) => {
            const from = model!.physio(a.physio_id)?.name ?? "";
            const to = model!.physio(model!.physioOf(a.id))?.name ?? "";
            return `<li class="rounded-xl border border-gray-200 px-3 py-2"><b class="block">${escapeHtml(a.patient.name)} · ${escapeHtml(formatearHora(a.start_time))}</b>${escapeHtml(from)} → ${escapeHtml(to)}</li>`;
        });
        $("#reorderReviewList").innerHTML = items.join("");
        commitBtn.disabled = problems > 0;
        commitBtn.textContent = problems > 0 ? `Resuelve ${problems} ${problems === 1 ? "aviso" : "avisos"} primero` : `Concluir ${items.length} ${items.length === 1 ? "cambio" : "cambios"}`;
        review.showModal();
    }

    async function commit(): Promise<void> {
        if (!model || saving) return;
        saving = true;
        commitBtn.disabled = true;
        commitBtn.textContent = "Guardando…";
        const date = model.current.date;
        try {
            const res = await fetch(`${API_BASE}/${date}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ changes: model.payload() }),
            });
            const body = (await res.json().catch(() => ({}))) as ApiError & { changed_appointment_ids?: number[] };
            review.close();
            if (res.ok) {
                const count = body.changed_appointment_ids?.length ?? 0;
                model.clearAfterCommit(await fetchDay(date));
                showBanner("ok", `${count} ${count === 1 ? "cambio guardado" : "cambios guardados"}. Todos ya ven el nuevo orden.`);
            } else {
                await load(date, "refresh");
                if (body.code === "STALE_APPOINTMENTS" && body.appointment_ids) model.markStale(body.appointment_ids);
                showBanner("err", body.error || "No se pudo guardar. No se cambió nada.");
            }
        } catch {
            review.close();
            showBanner("err", "No hay conexión con el servidor. No se guardó nada; tu borrador sigue aquí.");
        } finally {
            saving = false;
            render();
        }
    }

    // ---------- eventos ----------
    list.addEventListener("click", (event) => {
        if (!model) return;
        const target = event.target as HTMLElement;
        const pickBtn = target.closest<HTMLElement>("[data-pick]");
        if (pickBtn) return openPicker(Number(pickBtn.dataset.pick), pickBtn);
        const theirs = target.closest<HTMLElement>("[data-theirs]");
        if (theirs) {
            model.keepTheirs(Number(theirs.dataset.theirs));
            return render();
        }
        const mine = target.closest<HTMLElement>("[data-mine]");
        if (mine) {
            model.keepMine(Number(mine.dataset.mine));
            render();
        }
    });
    $("#reorderPickOptions").addEventListener("click", (event) => {
        const option = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-physio]");
        if (option && !option.disabled) choose(Number(option.dataset.physio));
    });
    for (const dialog of [pick, review]) {
        dialog.addEventListener("click", (event) => {
            const target = event.target as HTMLElement;
            if (target === dialog || target.closest("[data-close]")) dialog === pick ? closePicker() : dialog.close();
        });
    }
    undoBtn.addEventListener("click", () => {
        model?.undo();
        showToast("Cambio deshecho");
        render();
    });
    discardBtn.addEventListener("click", () => {
        model?.discard();
        showToast("Borrador descartado. Puedes deshacerlo.");
        render();
    });
    reviewBtn.addEventListener("click", openReview);
    commitBtn.addEventListener("click", () => void commit());
    rangeNow.addEventListener("click", () => {
        range = "now";
        render();
    });
    rangeDay.addEventListener("click", () => {
        range = "day";
        render();
    });
    dateInput.addEventListener("change", () => {
        if (!dateInput.value) return;
        if (model?.changedAppointments().length && !window.confirm("Tienes cambios sin guardar en este día. ¿Cambiar de fecha y descartarlos?")) {
            dateInput.value = model.current.date;
            return;
        }
        void load(dateInput.value);
    });
    window.addEventListener("beforeunload", (event) => {
        if (model?.changedAppointments().length) event.preventDefault();
    });

    // Tiempo real: cambios de cualquier pantalla (Agenda, bot, enlace, otro fisio).
    const socket = connectAgendaSocket();
    const scheduleRefresh = () => {
        window.clearTimeout(socketTimer);
        socketTimer = window.setTimeout(() => {
            if (model) void load(model.current.date, "refresh");
        }, SOCKET_REFRESH_DEBOUNCE_MS);
    };
    const touchesDay = (payload: { currentday?: string; idappointment?: string | number; id?: string | number }) => {
        if (!model) return false;
        if (payload?.currentday) return String(payload.currentday).slice(0, 10) === model.current.date;
        const id = Number(payload?.idappointment ?? payload?.id);
        return model.current.appointments.some((a) => a.id === id);
    };
    for (const event of ["appointment_created", "appointment_updated", "appointment_deleted"]) {
        socket.on(event, (payload: { currentday?: string }) => {
            if (touchesDay(payload)) scheduleRefresh();
        });
    }
    window.setInterval(() => {
        if (document.visibilityState === "visible" && model && !saving) void load(model.current.date, "refresh");
    }, BACKGROUND_REFRESH_MS);

    // Fecha local del dispositivo (como la Agenda); la API corrige el mínimo con su "hoy".
    if (!dateInput.value) {
        const now = new Date();
        dateInput.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    }
    void load(dateInput.value);
}
