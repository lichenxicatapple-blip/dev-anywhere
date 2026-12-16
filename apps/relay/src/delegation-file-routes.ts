import { WebSocket } from "ws";
import {
  DELEGATION_CHUNK_BYTES,
  DELEGATION_WINDOW_BYTES,
  serializeControl,
  RemoteIceCandidates,
  type DelegationPeerMessage,
  type ControlMessage,
  type DecodedFileStreamFrame,
  type DelegationFile,
  type DelegationFileMessage,
  type RelayControlMessage,
} from "@dev-anywhere/shared";

interface Route {
  source: WebSocket;
  destination: WebSocket;
  files: readonly DelegationFile[];
  current(): boolean;
  progress(): void;
  index: number;
  offset: number;
  stream?: Stream;
  // undefined = not negotiated, null = permanently retired for this delivery.
  peer?: {
    id: string;
    answered: boolean;
    fromSource: RemoteIceCandidates;
    fromDestination: RemoteIceCandidates;
  } | null;
}

interface Stream {
  id: string;
  route: Route;
  source: WebSocket;
  destination: WebSocket;
  index: number;
  size: number;
  sequence: number;
  sent: number;
  acknowledged?: number;
  finishing: boolean;
}

function send(socket: WebSocket, data: RelayControlMessage | Buffer) {
  if (socket.readyState !== WebSocket.OPEN) return;
  const binary = Buffer.isBuffer(data);
  socket.send(binary ? data : serializeControl(data), { binary, compress: false }, (error) => {
    if (error) socket.terminate();
  });
}

/** Only a prepared delivery can bind a pair of authenticated /proxy-files sockets.
 * A new stream (and sequence space) is required after either file socket closes. */
export class DelegationFileRoutes {
  private readonly sockets = new WeakMap<WebSocket, WebSocket>();
  private readonly routes = new Map<string, Route>();
  private readonly streams = new Map<string, Stream>();

  authorize(id: string, route: Omit<Route, "index" | "offset" | "stream" | "peer">) {
    this.routes.set(id, { ...route, index: 0, offset: 0 });
  }

  signal(socket: WebSocket, message: DelegationPeerMessage) {
    const { deliveryId, peerId } = message;
    const route = this.routes.get(deliveryId);
    if (!route || !route.current() || route.stream || route.peer === null) return;
    const { source, destination, peer } = route;
    if (socket !== source && socket !== destination) return;
    if (message.type === "agent_delegate_peer_offer") {
      if (socket !== source || peer || route.index !== 0) return;
      const forward = (to: WebSocket) => {
        const queue = new RemoteIceCandidates();
        queue.activate((candidate) =>
          send(to, { type: "agent_delegate_peer_candidate", deliveryId, peerId, candidate }),
        );
        return queue;
      };
      route.peer = {
        id: peerId,
        answered: false,
        fromSource: forward(destination),
        fromDestination: forward(source),
      };
      send(destination, message);
      return;
    }
    if (!peer || peer.id !== peerId) return;
    if (message.type === "agent_delegate_peer_close") {
      route.peer = null;
      send(socket === source ? destination : source, message);
      return;
    }
    if (message.type === "agent_delegate_peer_candidate") {
      if (socket === source) peer.fromSource.add(message.candidate);
      else if (peer.answered) peer.fromDestination.add(message.candidate);
      return;
    }
    if (socket !== destination) return;
    if (message.type === "agent_delegate_peer_answer") {
      if (peer.answered) return;
      peer.answered = true;
      send(source, message);
      return;
    }

    // Only the authenticated writer can advance the lease or release commit.
    const file = route.files[route.index];
    if (!peer.answered || !file || message.index !== route.index) return;
    if (message.type === "agent_delegate_peer_progress") {
      if (message.offset > route.offset && message.offset <= file.size) {
        route.offset = message.offset;
        route.progress();
      }
      return;
    }
    this.published(route);
    // The source must observe this barrier before its next open or commit.
    send(source, message);
  }

  private published(route: Route) {
    route.index++;
    route.offset = 0;
    route.progress();
  }

  complete(id: string): boolean {
    const route = this.routes.get(id);
    return !route || (route.index === route.files.length && !route.stream);
  }

  revoke(id: string) {
    const route = this.routes.get(id);
    this.routes.delete(id);
    if (route?.stream) this.reset(route.stream, false);
  }

  connected(control: WebSocket, file: WebSocket) {
    const previous = this.sockets.get(control);
    if (previous) this.disconnected(control, previous);
    this.sockets.set(control, file);
  }

  disconnected(control: WebSocket, file: WebSocket) {
    if (this.sockets.get(control) !== file) return;
    this.sockets.delete(control);
    for (const stream of this.streams.values()) {
      if (stream.source === file || stream.destination === file) this.reset(stream, true);
    }
  }

  private detach(stream: Stream) {
    this.streams.delete(stream.id);
    stream.route.stream = undefined;
  }

  private reset(stream: Stream, retryable: boolean) {
    this.detach(stream);
    const reset = { type: "agent_delegate_file_reset", streamId: stream.id, retryable } as const;
    send(stream.source, reset);
    send(stream.destination, reset);
  }

  private open(source: WebSocket, message: ControlMessage<"agent_delegate_file_open">) {
    const { streamId, deliveryId, index } = message;
    const route = this.routes.get(deliveryId);
    if (!route || this.sockets.get(route.source) !== source) return;
    const destination = this.sockets.get(route.destination);
    // Reopening the last published file is necessary if only the saved ACK was lost.
    if (
      !route.current() ||
      !route.files[index] ||
      (index !== route.index && index !== route.index - 1) ||
      route.stream ||
      this.streams.has(streamId)
    ) {
      send(source, { type: "agent_delegate_file_reset", streamId, retryable: false });
      return;
    }
    // Control and file sockets are independent. The first authorized open
    // fences direct frames even if it overtakes the source's close signal.
    if (route.peer)
      send(route.destination, {
        type: "agent_delegate_peer_close",
        deliveryId,
        peerId: route.peer.id,
      });
    route.peer = null;
    if (destination?.readyState !== WebSocket.OPEN) {
      send(source, { type: "agent_delegate_file_reset", streamId, retryable: true });
      return;
    }
    const stream: Stream = {
      id: streamId,
      route,
      source,
      destination,
      index,
      size: route.files[index].size,
      sequence: 0,
      sent: 0,
      finishing: false,
    };
    route.stream = stream;
    this.streams.set(streamId, stream);
    send(destination, message);
  }

  handle(socket: WebSocket, message: DelegationFileMessage) {
    if (message.type === "agent_delegate_file_open") return this.open(socket, message);
    const stream = this.streams.get(message.streamId);
    if (!stream || (stream.source !== socket && stream.destination !== socket)) return;
    const { route } = stream;
    if (!route.current()) return this.reset(stream, false);
    if (message.type === "agent_delegate_file_reset") return this.reset(stream, message.retryable);
    if (message.type === "agent_delegate_file_finish") {
      if (socket !== stream.source || stream.finishing || stream.acknowledged !== stream.size)
        return;
      stream.finishing = true;
      send(stream.destination, message);
      return;
    }
    if (socket !== stream.destination) return;
    if (message.type === "agent_delegate_file_saved") {
      if (!stream.finishing) return;
      this.detach(stream);
      if (stream.index === route.index) this.published(route);
      send(stream.source, message);
      return;
    }
    const { offset } = message;
    if (stream.finishing || offset > stream.size) return this.reset(stream, false);
    if (stream.acknowledged === undefined) {
      const minimum = stream.index === route.index ? route.offset : stream.size;
      if (offset < minimum) return this.reset(stream, false);
      stream.sent = offset;
    } else {
      if (offset <= stream.acknowledged) return;
      if (offset > stream.sent) return this.reset(stream, false);
    }
    stream.acknowledged = offset;
    if (stream.index === route.index && offset > route.offset) {
      route.offset = offset;
      route.progress();
    }
    send(stream.source, message);
  }

  binary(socket: WebSocket, frame: DecodedFileStreamFrame, bytes: Buffer) {
    const stream = this.streams.get(frame.streamId);
    if (!stream || stream.source !== socket) return;
    const length = frame.data.byteLength;
    if (
      !stream.route.current() ||
      stream.acknowledged === undefined ||
      stream.finishing ||
      frame.chunkSeq !== stream.sequence ||
      !length ||
      length > DELEGATION_CHUNK_BYTES ||
      stream.sent + length > Math.min(stream.size, stream.acknowledged + DELEGATION_WINDOW_BYTES)
    )
      return this.reset(stream, false);
    stream.sent += length;
    stream.sequence++;
    send(stream.destination, bytes);
  }
}
