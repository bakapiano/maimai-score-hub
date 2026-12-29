export type MessageScene = 'c2c' | 'group';

export type MessageAttachment = {
  content_type?: string;
  filename?: string;
  url?: string;
  size?: number;
  width?: number;
  height?: number;
};

export type MessageContext = {
  scene: MessageScene;
  groupOpenId: string;
  userOpenId: string;
  msgId: string;
  content: string;
  attachments: MessageAttachment[];
  eventId?: string;
};

export type InteractionContext = {
  interactionId: string;
  scene: MessageScene;
  groupOpenId: string;
  userOpenId: string;
  msgId: string;
  buttonId: string;
  buttonData: string;
  rawType?: number;
};

export type KeyboardButton = {
  id: string;
  render_data: {
    label: string;
    visited_label: string;
    style: 0 | 1;
  };
  action: {
    type: 0 | 1 | 2;
    permission: {
      type: 0 | 1 | 2 | 3;
      specify_user_ids?: string[];
    };
    data: string;
    enter?: boolean;
  };
};

export type KeyboardRow = {
  buttons: KeyboardButton[];
};

export type KeyboardPayload = {
  content: {
    rows: KeyboardRow[];
  };
};

export type InboundEventHandler = {
  onMessage: (ctx: MessageContext) => Promise<void> | void;
  onInteraction: (ctx: InteractionContext) => Promise<void> | void;
  onSystemEvent?: (eventType: string, data: Record<string, unknown>) => void;
};

export interface BotTransport {
  start(): Promise<void>;
  stop(): Promise<void>;
}
