import type { ClientRole, WsClientMessage, WsServerMessage } from '@shared/protocol';

type MessageListener = (msg: WsServerMessage) => void;
type ConnectionListener = (connected: boolean) => void;

export class SignalingClient {
  private ws: WebSocket | null = null;
  private closedByUser = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private messageListeners = new Set<MessageListener>();
  private connectionListeners = new Set<ConnectionListener>();
  public clientId: string | null = null;

  constructor(private role: ClientRole) {}

  public connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  public disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  public send(msg: WsClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  public onMessage(listener: MessageListener): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  public onConnection(listener: ConnectionListener): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  private emitConnection(connected: boolean): void {
    for (const listener of this.connectionListeners) {
      listener(connected);
    }
  }

  private openSocket(): void {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.emitConnection(true);
      this.send({ type: 'register', role: this.role });
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as WsServerMessage;
        if (msg.type === 'registered') {
          this.clientId = msg.clientId;
        }
        for (const listener of this.messageListeners) {
          listener(msg);
        }
      } catch {
        // Ignore invalid JSON
      }
    };

    ws.onclose = () => {
      this.ws = null;
      this.emitConnection(false);
      if (!this.closedByUser) {
        const delay = Math.min(4000, 500 * Math.pow(1.6, this.reconnectAttempt));
        this.reconnectAttempt++;
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
      }
    };

    ws.onerror = () => {
      ws.close();
    };
  }
}
