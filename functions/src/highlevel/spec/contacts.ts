// HighLevel Contacts: read operations (D15a).
import {
  CURSOR_SCHEMA,
  DEFAULT_PAGE_SIZE,
  ID_SCHEMA,
  PAGE_SIZE_SCHEMA,
  type OperationSpec,
} from "./types.js";

/** HighLevel's documented maximum for the contacts search text. */
const CONTACTS_QUERY_MAX_LENGTH = 75;

export const contactsOperations: OperationSpec[] = [
  {
    // https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced
    // Body per SearchBodyV2DTO: locationId and pageLimit (max 500) required;
    // `page` and `searchAfter` are alternatives, and only `searchAfter` reaches
    // past 10,000 results, so the cursor always uses it. Each returned contact
    // carries its own `searchAfter` array. Filters and sort are left out for now.
    // To verify live: that `searchAfter` is on every contact without asking
    // for it, and that an empty `query` returns all contacts.
    resource: "contacts",
    operation: "search",
    risk: "read",
    method: "POST",
    path: "/contacts/search",
    version: "v3",
    scope: "contacts.readonly",
    kind: "list",
    locationId: "body",
    params: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: CONTACTS_QUERY_MAX_LENGTH },
        pageLimit: PAGE_SIZE_SCHEMA,
        cursor: CURSOR_SCHEMA,
      },
    },
    paramsIn: { query: "body", pageLimit: "body" },
    defaults: { pageLimit: DEFAULT_PAGE_SIZE },
    itemsPath: ["contacts"],
    pagination: { style: "searchAfter", limitParam: "pageLimit" },
    docsUrl: "https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced",
    // Item fields from the 200 response schema on docsUrl (fetched 7 Dec 2026).
    responseFields: [
      "id", "contactName", "firstName", "lastName", "email", "phone", "companyName", "tags",
      "dateAdded", "dateUpdated", "lastActivity", "city", "state", "country", "timezone", "source",
      "type", "assignedTo",
    ],
  },
  {
    // https://marketplace.gohighlevel.com/docs/ghl/contacts/get-contact
    // Response: `{ contact: {...} }`. HighLevel answers 403 when the contact
    // belongs to another location, so a foreign contactId can't leak data; the
    // gateway maps that 403 to 404, like a missing contact.
    resource: "contacts",
    operation: "get",
    risk: "read",
    method: "GET",
    path: "/contacts/{contactId}",
    version: "v3",
    scope: "contacts.readonly",
    kind: "get",
    locationId: "none",
    params: {
      type: "object",
      additionalProperties: false,
      required: ["contactId"],
      properties: { contactId: ID_SCHEMA },
    },
    paramsIn: { contactId: "path" },
    itemPath: ["contact"],
    docsUrl: "https://marketplace.gohighlevel.com/docs/ghl/contacts/get-contact",
    // Record fields from the 200 response schema on docsUrl (fetched 7 Dec 2026); note `name` here, `contactName` in search.
    responseFields: [
      "id", "name", "firstName", "lastName", "email", "phone", "companyName", "tags", "dateAdded",
      "dateUpdated", "lastActivity", "address1", "city", "state", "country", "postalCode", "website",
      "timezone", "source", "type", "assignedTo", "dnd",
    ],
  },
];
