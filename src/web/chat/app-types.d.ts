// Shared client types for the chat app. state.ts creates the base object and
// feature modules attach the remaining members during initialization, so the
// complete surface lives here. Domain shapes list only the fields the client reads.
import type { LS } from "./state.js";
import type { ChatUi } from "./ui-message.js";

export type PanelMode = "dialog" | "pane";

export interface ChatError extends Error {
  identityConflict?: boolean;
  network?: boolean;
  status?: number;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  keepalive?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface Member {
  sessionID: string;
  name: string;
  type?: "human" | "agent" | "channel";
  activity?: string;
  membershipID?: string;
}

export interface Participant {
  id?: string;
  name: string;
  sessionID?: string;
  joinedAt?: number;
}

export interface Resource {
  id: string;
  name: string;
  roomId?: string;
  roomID?: string;
  mimeType?: string;
  size?: number;
  createdAt?: number;
  uploaderName?: string;
  uploaderSessionID?: string;
}

export interface Message {
  id: string;
  text: string;
  ui?: ChatUi;
  senderId: string;
  createdAt: number;
  seq?: number;
  roomId?: string;
  senderSessionID?: string;
  isQuestion?: boolean;
  answerToMessageID?: string;
  answeredByMessageID?: string;
  answerQuestionExcerpt?: string;
  recalledAt?: number;
  recalledBy?: string;
  pending?: boolean;
  clientMessageID?: string;
  replyToMessageID?: string;
  ids?: string[];
  ready?: boolean;
  canConvert?: boolean;
  conversion?: File;
  _revealed?: boolean;
  _revealedText?: string;
}

export interface Room {
  id: string;
  name: string;
  messages: Message[];
  ownerId?: string;
  adminIds?: string[];
  adminSessionID?: string;
  description?: string;
  joinPolicy?: string;
  receptionAgent?: string | null;
  kind?: string;
  joined?: boolean;
  directSessionIDs?: string[];
  hasMore?: boolean;
  lastReadTs?: number;
  // Server-side count after this session's read watermark; the sidebar falls
  // back to it for a room this tab never opened.
  unread?: number;
  openQuestions?: number;
  participants?: Participant[];
  recallVersion?: number;
  successorId?: string;
}

export interface RoomEntry {
  room: Room;
  name: string;
  unreadIds: Map<string, Message>;
  unreadOverflow: boolean;
  preview: string;
  previewAt: number;
  position: number;
  readTs: number;
  // Set while an optimistic open-room read waits for the server; restored if it
  // never lands.
  readTsBeforeAck?: number;
  // True between the optimistic open-room read and the server's answer: the rail
  // shows 0 until then instead of the stale server count.
  readPending?: boolean;
  receivedTs: number;
  recallVersion: number;
  recallStale?: boolean;
  historyComplete?: boolean;
  historyBeforeSeq?: number | null;
}

export interface FailedMessage {
  id: string;
  text: string;
  isQuestion?: boolean;
  clientMessageID?: string;
  replyToMessageID?: string;
  replyTarget?: ReplyTarget;
}

export interface ReplyTarget {
  id: string;
  text: string;
  senderId: string;
  senderSessionID?: string;
  isQuestion?: boolean;
  autoMention?: string;
}

export interface ReadingPosition {
  messageId: string;
  offset: number;
  atBottom: boolean;
}

export interface ReadAnchorGuard {
  roomId?: string;
  missing?: boolean;
  landingId?: string;
}

export interface ReceiptObservation {
  roomId?: string;
  generation: number;
}

export interface ReceiptReader {
  sessionID: string;
  name?: string;
}

// Delivery confirmation is weaker than a read receipt: it proves the
// notification reached the session, not that the message was read.
export interface ReceiptDelivery {
  sessionID: string;
  name?: string;
  deliveredAt?: number;
}

export interface ReceiptData {
  messageID: string;
  readers: ReceiptReader[];
  deliveredTo?: ReceiptDelivery[];
}

export type PendingAction =
  | { type: "join"; roomId: string; name: string }
  | { type: "create"; name: string; roomName: string; fromChat: boolean; joinPolicy: string };

export type CreateRoomInput = { name?: string; roomName?: string; fromChat?: boolean; joinPolicy?: string };

export interface MentionState {
  active: boolean;
  start: number;
  query: string;
  items: string[];
  index: number;
  editor: HTMLElement | null;
}

export interface PanelSurface {
  element?: HTMLDialogElement;
  close?: (restore?: boolean) => void;
}

export interface SearchHit {
  roomId?: string;
  messageId?: string;
  seq?: number;
}

export interface PreparedMessage {
  text: string;
  ids: string[];
  ready: boolean;
  canConvert?: boolean;
  overLimit?: boolean;
  conversion?: File;
}

export interface RecallEvent {
  id?: string;
  messageID?: string;
  recalledAt?: number;
  recalledBy?: string;
}

export interface I18nElement extends HTMLElement {
  _flashKey?: string;
  _i18nValues?: Record<string, string | number>;
}

export interface ListMetrics {
  height: number;
  top: number;
  client: number;
}

export type TranslationValues = Record<string, string | number>;
export type TranslationFunction = (values: TranslationValues) => string;
export type TranslationValue = string | TranslationFunction;
export type TranslationDictionary = Record<string, TranslationValue>;
export type TranslationTable = Record<string, TranslationDictionary>;

export interface BrowserIdentity {
  sessionID: string;
  name: string;
}

export interface AppState {
  room: Room | null;
  myName: string;
  unread: number;
  drafts: Map<string, string>;
  rooms: Map<string, RoomEntry>;
  pollGeneration: number;
  navigationGeneration: number;
  draftRevision: Map<string, number>;
  memberSessions: Map<string, Member[]>;
  retryingFailedIds: Set<string>;
  pollController: AbortController | null;
  memberRefreshTimer: number;
  receiptRefreshTimer: number;
  receiptObservationFrame: number;
  receiptObservation: ReceiptObservation | null;
  memberApiUnavailable: Set<string>;
  receiptApiUnavailable: Set<string>;
  receipts: Map<string, ReceiptData>;
  acknowledgedMessages: Map<string, Set<string>>;
  pendingAcknowledgements: Map<string, Set<string>>;
  pendingAction: PendingAction | null;
  watcherTimer: number;
  restored: boolean;
  resizeScrollAdjusting: boolean;
  layoutScrollAdjusting: boolean;
  readAnchorGuard: ReadAnchorGuard | null;
  userScrollIntentUntil: number;
  listMetrics: ListMetrics;
  followBottom: boolean;
  threadPointerDown: boolean;
  joinedIds: Set<string>;
  positions: Map<string, ReadingPosition | number>;
  lastReadTs: Map<string, number>;
  roomNames: Map<string, string>;
  failedMessages: Map<string, FailedMessage[]>;
  availableRooms?: Room[];
  focusMessageId?: string | null;
  focusHoldUntil?: number;
  polling?: boolean;
  sendingRooms?: Set<string>;
  restorePending?: Set<string>;
  restoreRetry?: boolean;
  restoring?: boolean;
  previousRoomId?: string;
  readRequests?: Set<string>;
  pendingJoinIds?: Set<string>;
  pendingJoinRequests: Set<string>;
  jumpToLoadedTop?: boolean;
  jumpToLoadedTopTimer?: number;
  contentSwitching?: boolean;
  joinBusy?: boolean;
}

export interface App {
  $: <T extends HTMLElement = HTMLElement>(selector: string) => T | null;
  state: AppState;
  rendered: number;
  firstMessageId: string | null;
  locale: string;
  pollDelay: number;
  copyTimer: number;
  failedRenderIds: Set<string>;
  LS: typeof LS;
  t: (key: string, values?: Record<string, string | number>) => string;
  api: (url: string, options?: RequestOptions) => Promise<unknown>;
  apiBlob: (url: string, options?: RequestOptions) => Promise<Blob>;
  setToken: (value: string) => string;
  postMediaIdentity: () => Promise<void>;
  setLocale: (locale: string) => void;
  applyLocale: () => void;
  intlLocale: () => string;
  fmtTime: (timestamp: number) => string;
  timeHM: (timestamp: number) => string;
  dayText: (timestamp: number) => string;
  setText: (element: I18nElement, key: string, values?: Record<string, string | number>) => void;
  flash: (button: I18nElement, key: string) => void;
  updateTitle: () => void;
  setOnline: (online: boolean) => void;
  showSendError: (key: string, values?: Record<string, string | number>) => void;
  hideSendError: (key?: string) => void;
  showJoinError: (key: string, values?: Record<string, string | number>) => void;
  hideJoinError: () => void;
  saveDraft: (roomId: string, text: string) => void;
  clearDraft: (roomId: string) => void;
  saveFailedMessages: (roomId: string, items: FailedMessage[]) => void;
  savePosition: (roomId: string, position: ReadingPosition) => void;
  saveReadTs: (roomId: string, timestamp: number) => void;
  clearPosition: (roomId: string) => void;
  saveJoinedIds: () => void;
  saveRoomNames: () => void;
  renderFailedMessages?: () => void;
  autoGrow?: (editor: HTMLElement) => void;
  updateDraftCount?: () => void;
  updateSendState?: () => void;
  renderMessages: (live?: boolean, tailLimit?: number) => { skipped: number };
  rerenderMessages: () => { skipped: number };
  settlePendingEcho?: (messages: Message[]) => void;
  settleSentMessage?: (messages: Message[], sentID: string, clientMessageID: string) => void;
  renderMessage: (message: Message, live?: boolean) => HTMLElement;
  decorateRow?: (row: HTMLElement, message: Message) => void;
  messageTime: (timestamp: number) => string;
  discardFailedMessage: (roomId: string, failedId: string) => void;
  retryFailedMessage: (roomId: string, failedId: string) => Promise<void>;
  jumpToBottom: () => void;
  updateJump: () => void;
  updateBadge: () => void;
  flushReadOnHide: () => void;
  markActiveRoomRead: (interactive?: boolean, opened?: boolean) => Promise<void>;
  send: () => Promise<boolean | void>;
  prepareMessage?: (roomId: string, caption: string) => PreparedMessage;
  completeAttachments?: (id: string, resourceIDs: string[]) => void;
  completeAttachmentsFromText?: (id: string, text: string) => void;
  renderAttachments: () => void;
  disposeRoomAttachments?: (roomId: string) => void;
  renderHead: () => void;
  renderMembers: () => void;
  renderReplyPreview?: () => void;
  renderRoomOptions: (list: HTMLElement, rooms: Room[]) => void;
  showJoin: (refresh?: boolean, preserveRoomListGeneration?: boolean) => void;
  showChat: () => void;
  showJoinPending: (roomId: string, name: string) => void;
  showRestoreFailure: (message: string) => void;
  enterRoom: (room: Room, name: string, intent?: number) => void;
  ensureJoinedRoom: (room: Room, name: string) => void;
  activateRoom: (roomId: string, preserveRoomListGeneration?: boolean) => void;
  joinRoom: (roomId: string, name: string) => Promise<void>;
  createRoom: (pending?: CreateRoomInput) => Promise<void>;
  setJoinBusy: (busy: boolean) => void;
  leaveRoom: (silent?: boolean) => Promise<void>;
  removeJoinedRoom: (roomId: string, options?: { leaveServer?: boolean; reason?: boolean; reconcile?: boolean }) => Promise<void>;
  deleteRoom: () => Promise<void>;
  copyRoomId: () => Promise<void>;
  autoJoin: () => Promise<void>;
  retryPendingAction: () => void;
  seedFromCache: () => Promise<void>;
  cacheRoomSoon?: (roomId: string) => void;
  startRoomWatcher: () => void;
  refreshRoomList: (automatic?: boolean) => Promise<void>;
  refreshRoomMeta: (roomId?: string, generation?: number) => Promise<void>;
  restoreJoinedRooms: (rooms: Room[], generation?: number) => Promise<void>;
  discoverDirectRooms: (rooms: Room[], generation?: number) => Promise<void>;
  mentionNames: () => Set<string>;
  mentionExists: (name: string) => boolean;
  mention: MentionState;
  mentionActive: boolean;
  updateMentionList?: (query?: string) => void;
  openMention: (start: number, query: string, input?: HTMLElement) => void;
  closeMention: () => void;
  recomputeMention: (input?: HTMLElement) => void;
  moveMention: (direction: number) => void;
  handleMentionKey: (event: KeyboardEvent, input: HTMLElement) => boolean;
  insertMention: (name: string) => void;
  loadManageableMembers: () => Promise<void>;
  loadVisibleReceipts: (roomId?: string, generation?: number) => Promise<void>;
  queueReceiptRefresh?: () => void;
  queueReceiptObservation?: () => void;
  ackVisibleMessages: (roomId?: string, generation?: number) => Promise<void>;
  startDirect: (member: Member) => Promise<void>;
  kickMember: (member: Member) => Promise<void>;
  createReceiptButton: (message: Message, own: boolean) => HTMLButtonElement;
  renderReceiptData: (roomId: string, receipts: ReceiptData[]) => void;
  replyTargetFor?: (roomId: string) => ReplyTarget | undefined;
  setReplyTarget: (roomId: string, target: ReplyTarget | null) => void;
  clearReplyTarget: (roomId: string) => void;
  startPolling: () => void;
  stopPolling: () => void;
  reconcileRoom?: (roomId: string, generation?: number, syncHistory?: boolean) => Promise<void>;
  lastReconcileAt?: number;
  openFilesDialog: () => void;
  openTasksDialog: () => void;
  openPalette: () => void;
  openSettings: () => void;
  openChatSettings: () => void;
  openCreateRoomDialog: () => void;
  closeCreateRoomDialog: (restore?: boolean) => void;
  showCreateRoomError: (key: string, values?: Record<string, string | number>) => void;
  hideCreateRoomError: () => void;
  openDocPreview: (roomId: string, resource: Resource, source: HTMLElement | null) => void;
  closeDocPreview?: (restoreFocus?: boolean) => void;
  openDiagram: (sourceSvg: SVGElement, sourceText: string) => void;
  openTokenBox: () => void;
  togglePanel: (selector: string) => void;
  closePanels: () => void;
  closeOtherPanelSurfaces: (except?: string) => void;
  dismissTopSurface: () => false | "blocked" | "closed";
  panelMode: (kind: string) => PanelMode;
  panelPlacement: (kind: string) => PanelMode;
  setPanelMode: (kind: string, mode: PanelMode) => void;
  watchPanel: (kind: string, watcher: () => void) => void;
  registerPanelSurface: (kind: string, handlers: PanelSurface) => void;
  registerDismissibleSurface: (id: string, handlers: PanelSurface) => void;
  lastFocus?: HTMLElement | null;
  setTheme: (value: string) => void;
  settingsOpen?: () => boolean;
  setWindowFrame: (value: "framed" | "borderless") => void;
  applyChatBackground: () => void;
  confirmAction: (text: string) => Promise<boolean>;
  focusChatComposer: (options?: { force?: boolean }) => boolean;
  focusComposer?: () => void;
  captureReadingPosition: () => void;
  preserveReadingLayout: (change: () => unknown) => Promise<void>;
  restoreReadingPosition: () => void;
  loadOlderHistory?: () => Promise<void>;
  loadIntegrations: () => void;
  hasIntegrationDraft?: () => boolean;
  refreshJoinRequests: () => void;
  refreshPendingJoinBadges?: (immediate?: boolean) => Promise<void>;
  clearJoinRequests: () => void;
  unansweredQuestionIds: (roomId?: string) => Set<string> | undefined;
  updateQuestionBadge: (count: number) => void;
  settleQuestionAnswer?: (roomId: string, questionId: string, answer: Message) => void;
  canRecallMessage: (message: Message) => boolean;
  applyRecall: (roomId: string, event: RecallEvent) => boolean;
  syncLoadedHistory: (roomId: string, generation: number) => Promise<boolean>;
  searchMessages: (query: string, scope?: string) => Promise<SearchHit[]>;
  openSearchHit: (hit: SearchHit) => Promise<boolean>;
  cancelThreadScrollAnimation?: () => void;
  animateThreadScrollTo?: (end: number) => void;
  animateThreadScrollBy?: (delta: number) => void;
  animateRoomSwitch?: (direction: number) => void;
  switchRoom?: (roomId: string, direction: number) => void;
}
