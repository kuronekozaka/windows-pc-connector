export const EDGE_PROTOCOL_VERSION = 1 as const;

export type EdgeAutomationRequestType =
  | "inspect_tab" | "screenshot_tab" | "open_tab" | "activate_tab" | "close_tab"
  | "navigate_tab" | "click_tab" | "hover_tab" | "scroll_tab" | "drag_tab"
  | "type_text" | "press_key" | "select_option" | "upload_file"
  | "download_file" | "list_downloads" | "handle_dialog" | "set_tab_control";
export type EdgeRequestType = "list_tabs" | "get_active_tab" | "read_tab" | "read_amazon_product" | "read_bookmarks" | "manage_bookmark" | EdgeAutomationRequestType;

export interface TabInfo {
  tabId: number;
  windowId: number;
  title: string;
  url: string;
  active: boolean;
}

export interface ActiveTabInfo {
  tabId: number;
  windowId: number;
  title: string;
  url: string;
}

export interface ReadTabInput {
  tabId: number;
  offset?: number;
  maxChars?: number;
  scope?: "auto" | "body";
  includeLinks?: boolean;
  linkOffset?: number;
}

export interface ReadTabResult {
  product?: Record<string, unknown>;
  tabId: number;
  windowId: number;
  title: string;
  url: string;
  headings: Array<{ level: number; text: string }>;
  text: string;
  source: "article" | "main" | "role-main" | "body";
  retrievedAt: string;
  offset: number;
  returnedChars: number;
  totalChars: number;
  truncated: boolean;
  nextOffset: number | null;
  links?: Array<{ text: string; url: string }>;
  linkOffset?: number;
  totalLinks?: number;
  nextLinkOffset?: number | null;
}

export interface EdgeWireRequest {
  protocolVersion: number;
  requestId: string;
  type: EdgeRequestType;
  payload: Record<string, unknown>;
}

export interface EdgeWireResponse {
  protocolVersion: number;
  requestId: string;
  type: "response";
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
}
