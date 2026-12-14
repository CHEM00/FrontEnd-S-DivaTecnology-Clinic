// Lógica de /reordenar sin DOM: el borrador de reasignaciones, el intercambio automático
// y la validación en vivo. La API vuelve a validar todo al concluir (GET/POST /Reordenar);
// aquí se valida antes para que la persona vea el problema sin esperar al guardado.

export interface PhysioWindow {
    start: string;
    end: string;
    break_start: string | null;
    break_end: string | null;
}

export interface ReorderPhysio {
    id: number;
    name: string;
    short_name: string;
    active: boolean;
    window: PhysioWindow | null;
}

export interface ReorderAppointment {
    id: number;
    start_time: string;
    end_time: string;
    status: string;
    reassignable: boolean;
    patient: { id: number; name: string };
    service: string | null;
    package_session: boolean;
    physio_id: number;
    version: string;
    last_change: { by: string | null; at: string } | null;
}

export interface ReorderHold {
    physio_id: number;
    start_time: string;
    end_time: string;
    expires_at: string;
}

export interface ReorderDay {
    date: string;
    today: string;
    now_time: string | null;
    physios: ReorderPhysio[];
    appointments: ReorderAppointment[];
    holds: ReorderHold[];
}

export interface ReassignmentPayload {
    appointment_id: number;
    physio_id: number;
    version: string;
}

// Estados que ocupan agenda (mismos que ACTIVE_APPOINTMENT_STATUSES en la API).
const OCCUPYING_STATUSES = new Set(["wait", "confirmed"]);
const MINUTES_PER_HOUR = 60;

export const toMinutes = (time: string): number => {
    const [h, m] = time.split(":").map(Number);
    return h * MINUTES_PER_HOUR + m;
};

interface Range {
    start: number;
    end: number;
}

const rangeOf = (item: { start_time: string; end_time: string }): Range => ({
    start: toMinutes(item.start_time),
    end: toMinutes(item.end_time),
});

const overlaps = (a: Range, b: Range): boolean => a.start < b.end && b.start < a.end;

export const occupiesAgenda = (appointment: ReorderAppointment): boolean => OCCUPYING_STATUSES.has(appointment.status);

// Misma regla que fitsWorkingWindow en la API.
export function fitsWindow(window: PhysioWindow | null, range: Range): boolean {
    if (!window) return false;
    if (range.start < toMinutes(window.start) || range.end > toMinutes(window.end)) return false;
    if (window.break_start && window.break_end && overlaps(range, { start: toMinutes(window.break_start), end: toMinutes(window.break_end) })) {
        return false;
    }
    return true;
}

export type PhysioOptionState =
    | { kind: "current" }
    | { kind: "free" }
    | { kind: "swap"; with: ReorderAppointment[] }
    | { kind: "not-working" }
    | { kind: "held"; until: string }
    | { kind: "inactive" };

export class ReorderDraft {
    private draft = new Map<number, number>();
    // Versión de cada cita cuando se empezó a editar: la que se manda al concluir.
    private baseVersion = new Map<number, string>();
    private undoStack: Array<{ draft: Map<number, number>; baseVersion: Map<number, string> }> = [];
    readonly stale = new Set<number>();

    constructor(private day: ReorderDay) {
        this.resetDraft();
    }

    get current(): ReorderDay {
        return this.day;
    }

    physioOf(appointmentId: number): number {
        return this.draft.get(appointmentId) ?? this.appointment(appointmentId).physio_id;
    }

    appointment(id: number): ReorderAppointment {
        const found = this.day.appointments.find((a) => a.id === id);
        if (!found) throw new Error(`Cita ${id} fuera del día cargado`);
        return found;
    }

    physio(id: number): ReorderPhysio | undefined {
        return this.day.physios.find((p) => p.id === id);
    }

    isChanged(appointmentId: number): boolean {
        return this.physioOf(appointmentId) !== this.appointment(appointmentId).physio_id;
    }

    // Citas que ocupan al fisio `physioId` a la hora de `appointment` en el borrador.
    occupants(physioId: number, appointment: ReorderAppointment): ReorderAppointment[] {
        return this.busyIn(physioId, rangeOf(appointment), appointment.id);
    }

    // Fisios activos que trabajan, no tienen cita ni apartado en todo ese rango (borrador).
    freePhysios(item: { start_time: string; end_time: string }): ReorderPhysio[] {
        const range = rangeOf(item);
        return this.day.physios.filter(
            (p) => p.active && fitsWindow(p.window, range) && !this.holdFor(p.id, item) && this.busyIn(p.id, range, null).length === 0,
        );
    }

    private busyIn(physioId: number, range: Range, excludeId: number | null): ReorderAppointment[] {
        return this.day.appointments.filter(
            (a) => a.id !== excludeId && occupiesAgenda(a) && this.physioOf(a.id) === physioId && overlaps(rangeOf(a), range),
        );
    }

    holdFor(physioId: number, item: { start_time: string; end_time: string }): ReorderHold | undefined {
        const range = rangeOf(item);
        return this.day.holds.find((h) => h.physio_id === physioId && overlaps(rangeOf(h), range));
    }

    // Igual que la API: si la cita ya está en el horario de su fisio, el nuevo también debe
    // trabajar a esa hora; si se agendó fuera de horario (extendido), no se exige.
    targetWorks(appointment: ReorderAppointment, physioId: number): boolean {
        const range = rangeOf(appointment);
        const original = this.physio(appointment.physio_id);
        if (!fitsWindow(original?.window ?? null, range)) return true;
        return fitsWindow(this.physio(physioId)?.window ?? null, range);
    }

    optionState(appointmentId: number, physioId: number): PhysioOptionState {
        const appointment = this.appointment(appointmentId);
        const physio = this.physio(physioId);
        if (physioId === this.physioOf(appointmentId)) return { kind: "current" };
        if (!physio?.active) return { kind: "inactive" };
        if (!this.targetWorks(appointment, physioId)) return { kind: "not-working" };
        const hold = this.holdFor(physioId, appointment);
        if (hold) return { kind: "held", until: hold.expires_at };
        const busy = this.occupants(physioId, appointment);
        return busy.length ? { kind: "swap", with: busy } : { kind: "free" };
    }

    // Asigna y, si el fisio estaba ocupado, le pasa sus citas al fisio que queda libre.
    assign(appointmentId: number, physioId: number): ReorderAppointment[] {
        const previous = this.physioOf(appointmentId);
        if (previous === physioId) return [];
        this.pushUndo();
        const moved = this.occupants(physioId, this.appointment(appointmentId));
        for (const other of moved) this.setPhysio(other.id, previous);
        this.setPhysio(appointmentId, physioId);
        return moved;
    }

    // Problemas del borrador por cita (el texto se muestra tal cual en su fila).
    problems(): Map<number, string> {
        const out = new Map<number, string>();
        for (const appointment of this.day.appointments) {
            if (!occupiesAgenda(appointment)) continue;
            const physioId = this.physioOf(appointment.id);
            const name = this.physio(physioId)?.short_name ?? "El fisio";
            const clash = this.occupants(physioId, appointment);
            if (clash.length) {
                out.set(appointment.id, `${name} quedaría con dos pacientes a la vez (${clash.map((c) => c.patient.name).join(", ")}).`);
            } else if (this.isChanged(appointment.id) && !this.targetWorks(appointment, physioId)) {
                out.set(appointment.id, `${name} no trabaja a esa hora.`);
            } else if (this.isChanged(appointment.id) && this.holdFor(physioId, appointment)) {
                out.set(appointment.id, `Un paciente está apartando a ${name} en línea a esa hora.`);
            }
        }
        return out;
    }

    changedAppointments(): ReorderAppointment[] {
        return this.day.appointments.filter((a) => this.isChanged(a.id));
    }

    payload(): ReassignmentPayload[] {
        return this.changedAppointments().map((a) => ({
            appointment_id: a.id,
            physio_id: this.physioOf(a.id),
            version: this.baseVersion.get(a.id) ?? a.version,
        }));
    }

    canUndo(): boolean {
        return this.undoStack.length > 0;
    }

    undo(): void {
        const last = this.undoStack.pop();
        if (!last) return;
        this.draft = last.draft;
        this.baseVersion = last.baseVersion;
        for (const id of [...this.stale]) if (!this.isChanged(id)) this.stale.delete(id);
    }

    discard(): void {
        this.pushUndo();
        this.resetDraft();
    }

    // Nueva foto del servidor (al cargar, por el socket o tras guardar). Las citas que el
    // borrador no tocó siguen al servidor; las que sí tocó conservan el cambio, y si alguien
    // las modificó mientras tanto quedan marcadas para que la persona decida.
    refresh(day: ReorderDay): void {
        this.day = day;
        const ids = new Set(day.appointments.map((a) => a.id));
        for (const id of [...this.draft.keys()]) {
            if (!ids.has(id)) {
                this.draft.delete(id);
                this.baseVersion.delete(id);
                this.stale.delete(id);
                continue;
            }
            if (!this.isChanged(id)) {
                this.draft.delete(id);
                this.baseVersion.delete(id);
                this.stale.delete(id);
            } else if (this.baseVersion.get(id) !== this.appointment(id).version) {
                this.stale.add(id);
            }
        }
    }

    // Tras un guardado exitoso: el servidor ya tiene el borrador.
    clearAfterCommit(day: ReorderDay): void {
        this.day = day;
        this.undoStack = [];
        this.resetDraft();
    }

    keepTheirs(appointmentId: number): void {
        this.pushUndo();
        this.draft.delete(appointmentId);
        this.baseVersion.delete(appointmentId);
        this.stale.delete(appointmentId);
    }

    keepMine(appointmentId: number): void {
        this.baseVersion.set(appointmentId, this.appointment(appointmentId).version);
        this.stale.delete(appointmentId);
    }

    markStale(ids: number[]): void {
        for (const id of ids) if (this.isChanged(id)) this.stale.add(id);
    }

    private setPhysio(appointmentId: number, physioId: number): void {
        const appointment = this.appointment(appointmentId);
        if (!this.baseVersion.has(appointmentId)) this.baseVersion.set(appointmentId, appointment.version);
        if (physioId === appointment.physio_id) {
            this.draft.delete(appointmentId);
            this.baseVersion.delete(appointmentId);
        } else {
            this.draft.set(appointmentId, physioId);
        }
    }

    private pushUndo(): void {
        this.undoStack.push({ draft: new Map(this.draft), baseVersion: new Map(this.baseVersion) });
    }

    private resetDraft(): void {
        this.draft = new Map();
        this.baseVersion = new Map();
        this.stale.clear();
    }
}
