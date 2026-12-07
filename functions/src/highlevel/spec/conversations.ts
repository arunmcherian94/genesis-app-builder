// HighLevel Conversations: read operations (D15a).
import {
  CURSOR_SCHEMA,
  DEFAULT_PAGE_SIZE,
  ID_SCHEMA,
  MAX_SEARCH_TEXT_LENGTH,
  PAGE_SIZE_SCHEMA,
  type OperationSpec,
} from "./types.js";

export const conversationsOperations: OperationSpec[] = [
  {
    // https://marketplace.gohighlevel.com/docs/ghl/conversations/search-conversation
    // Query params: locationId (required), contactId, query, limit (default
    // 20, no documented maximum), startAfterDate ("the sort value of the last
    // document"). Response: `{ conversations: [...], total }`.
    // To verify live: the reference lists no sort field on a conversation, so
    // the client takes the last item's `sort[0]` and falls back to its
    // `lastMessageDate` (both milliseconds); check which one HighLevel returns.
    resource: "conversations",
    operation: "search",
    risk: "read",
    method: "GET",
    path: "/conversations/search",
    version: "v3",
    scope: "conversations.readonly",
    kind: "list",
    locationId: "query",
    params: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: MAX_SEARCH_TEXT_LENGTH },
        contactId: ID_SCHEMA,
        limit: PAGE_SIZE_SCHEMA,
        cursor: CURSOR_SCHEMA,
      },
    },
    paramsIn: { query: "query", contactId: "query", limit: "query" },
    defaults: { limit: DEFAULT_PAGE_SIZE },
    itemsPath: ["conversations"],
    pagination: { style: "startAfterDate", limitParam: "limit" },
    docsUrl: "https://marketplace.gohighlevel.com/docs/ghl/conversations/search-conversation",
    // Item fields from the 200 response schema on docsUrl (fetched 7 Dec 2026).
    responseFields: [
      "id", "contactId", "contactName", "fullName", "email", "phone", "lastMessageBody",
      "lastMessageType", "type", "unreadCount",
    ],
  },
  {
    // https://marketplace.gohighlevel.com/docs/ghl/conversations/get-messages
    // Query params: lastMessageId, limit (default 20, no documented maximum).
    // Response: `{ messages: { lastMessageId, nextPage, messages: [...] } }`;
    // `nextPage` is true when the page is full. No locationId: HighLevel
    // scopes the conversation to the token's location.
    // To verify live: that a conversation of another location is refused.
    resource: "conversations",
    operation: "getMessages",
    risk: "read",
    method: "GET",
    path: "/conversations/{conversationId}/messages",
    version: "v3",
    scope: "conversations/message.readonly",
    kind: "list",
    locationId: "none",
    params: {
      type: "object",
      additionalProperties: false,
      required: ["conversationId"],
      properties: {
        conversationId: ID_SCHEMA,
        limit: PAGE_SIZE_SCHEMA,
        cursor: CURSOR_SCHEMA,
      },
    },
    paramsIn: { conversationId: "path", limit: "query" },
    itemsPath: ["messages", "messages"],
    pagination: { style: "lastMessageId" },
    docsUrl: "https://marketplace.gohighlevel.com/docs/ghl/conversations/get-messages",
    // Item fields from the 200 response schema on docsUrl (fetched 7 Dec 2026).
    responseFields: [
      "id", "conversationId", "contactId", "type", "messageType", "direction", "status", "body",
      "contentType", "dateAdded", "source", "userId", "attachments",
    ],
  },
];
