// HighLevel Calendars: read operations (D15a).
import { ID_SCHEMA, type OperationSpec } from "./types.js";

/** Epoch milliseconds, as HighLevel's calendar events range takes them. */
const EPOCH_MS_SCHEMA = { type: "integer", minimum: 0 } as const;

export const calendarsOperations: OperationSpec[] = [
  {
    // https://marketplace.gohighlevel.com/docs/ghl/calendars/get-calendars
    // Query params: locationId (required), groupId, showDrafted.
    // Response: `{ calendars: [...] }`, all at once (no pagination).
    resource: "calendars",
    operation: "list",
    risk: "read",
    method: "GET",
    path: "/calendars/",
    version: "v3",
    scope: "calendars.readonly",
    kind: "list",
    locationId: "query",
    params: {
      type: "object",
      additionalProperties: false,
      properties: { groupId: ID_SCHEMA },
    },
    paramsIn: { groupId: "query" },
    itemsPath: ["calendars"],
    pagination: { style: "none" },
    docsUrl: "https://marketplace.gohighlevel.com/docs/ghl/calendars/get-calendars",
    // Item fields from the 200 response schema on docsUrl (fetched 7 Dec 2026).
    responseFields: [
      "id", "name", "description", "isActive", "calendarType", "eventType", "groupId",
      "slotDuration", "slotDurationUnit", "eventColor",
    ],
  },
  {
    // https://marketplace.gohighlevel.com/docs/ghl/calendars/get-calendar-events
    // Query params: locationId, startTime and endTime (required, epoch
    // milliseconds; the reference types them as strings, they travel in the
    // query string either way), and exactly one of calendarId, groupId or
    // userId. HighLevel widens the range to whole days in the location's
    // timezone. Response: `{ events: [...] }`, no pagination.
    // To verify live: whether a very wide range is capped or refused.
    resource: "calendars",
    operation: "getEvents",
    risk: "read",
    method: "GET",
    path: "/calendars/events",
    version: "v3",
    scope: "calendars/events.readonly",
    kind: "list",
    locationId: "query",
    params: {
      type: "object",
      additionalProperties: false,
      required: ["startTime", "endTime"],
      properties: {
        calendarId: ID_SCHEMA,
        groupId: ID_SCHEMA,
        userId: ID_SCHEMA,
        startTime: EPOCH_MS_SCHEMA,
        endTime: EPOCH_MS_SCHEMA,
      },
      // Strict mode wants each required name defined beside it; the parent
      // already checks the value, so `true` here only names it.
      oneOf: [
        { required: ["calendarId"], properties: { calendarId: true } },
        { required: ["groupId"], properties: { groupId: true } },
        { required: ["userId"], properties: { userId: true } },
      ],
    },
    paramsIn: {
      calendarId: "query",
      groupId: "query",
      userId: "query",
      startTime: "query",
      endTime: "query",
    },
    itemsPath: ["events"],
    pagination: { style: "none" },
    docsUrl: "https://marketplace.gohighlevel.com/docs/ghl/calendars/get-calendar-events",
    // Item fields from the 200 response schema on docsUrl (fetched 7 Dec 2026).
    responseFields: [
      "id", "title", "startTime", "endTime", "calendarId", "contactId", "groupId",
      "appointmentStatus", "assignedUserId", "address", "notes", "dateAdded",
    ],
  },
];
