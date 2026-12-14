import { io, type Socket } from "socket.io-client";
import { SOCKET_URL } from "../config";

// Socket de la agenda (eventos appointment_created / _updated / _deleted).
// Vive en el dominio de la API y la cookie de sesión no viaja hasta allá: en cada
// (re)conexión se pide un boleto de corta duración por el proxy /api (que sí lleva la
// cookie) y se presenta en el handshake.
interface SocketTicket {
    ticket?: string;
}

export function connectAgendaSocket(): Socket {
    return io(SOCKET_URL, {
        auth: (cb: (data: SocketTicket) => void) => {
            fetch("/api/v1/Socket/ticket", { method: "POST" })
                .then((res): Promise<SocketTicket> => (res.ok ? res.json() : Promise.resolve({})))
                .then((data) => cb({ ticket: data.ticket }))
                .catch(() => cb({}));
        },
    });
}
