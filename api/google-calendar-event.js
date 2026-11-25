// /api/google-calendar-event.js

const { kv } = require("@vercel/kv");

function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload, null, 2));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") {
    return req.body;
  }

  return await new Promise((resolve) => {
    let data = "";

    req.on("data", (chunk) => {
      data += chunk;
    });

    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function asString(value) {
  return value === undefined || value === null
    ? ""
    : String(value).trim();
}

function normalizePhoneNumber(phone = "") {
  const raw = asString(phone);
  const digits = raw.replace(/\D/g, "");

  if (digits.length === 10) {
    return `+1${digits}`;
  }

  if (digits.length === 11 && digits.startsWith("1")) {
    return `+${digits}`;
  }

  if (raw.startsWith("+") && digits.length >= 10) {
    return `+${digits}`;
  }

  return "";
}

function extractPhone(...values) {
  for (const value of values) {
    const text = asString(value);

    const match = text.match(
      /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/
    );

    if (match) {
      const normalized = normalizePhoneNumber(match[0]);

      if (normalized) {
        return normalized;
      }
    }
  }

  return "";
}
function extractLabeledName(description = "") {
  const match = asString(description).match(
    /^Name:\s*(.+)$/im
  );

  return match ? match[1].trim() : "";
}

function extractEmail(...values) {
  for (const value of values) {
    const match = asString(value).match(
      /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i
    );

    if (match) {
      return match[0].toLowerCase();
    }
  }

  return "";
}


function extractName(attendeeName, title) {
  const cleanTitle = asString(title);
  const cleanAttendee = asString(attendeeName);

  // Example: "Google Ads Consultation (Rose Dos Santos)"
  const parenthesesMatch = cleanTitle.match(
    /\(([^()]+)\)\s*$/
  );

  if (parenthesesMatch) {
    return parenthesesMatch[1].trim();
  }

  // Example: "Rose Dos Santos-Zoom Video-Medicare Meeting"
  const firstTitleSection =
    cleanTitle.split(/\s*[-–—]\s*/)[0];

  // Ignore Zapier's combined attendee-information block.
  const attendeeLooksStructured =
    /email:|responsestatus:|organizer:|self:/i.test(
      cleanAttendee
    );

  if (cleanAttendee && !attendeeLooksStructured) {
    return cleanAttendee;
  }

  return firstTitleSection || cleanTitle;
}
function parseManualCalendarTitle(title = "") {
  const parts = asString(title)
    .split("/")
    .map((part) => part.trim());

  if (parts.length < 3) {
    return null;
  }

  const name = parts[0];
  const phone = normalizePhoneNumber(parts[1]);
  const locationKey = parts[2]
  .trim()
  .toUpperCase()
  .replace(/[_-]+/g, " ")
  .replace(/\s+/g, " ");

  const locationMappings = {
    NB: {
      serviceKey: "existing_client_new_bedford",
      appointmentType: "New Bedford In-Person Appointment",
      meetingMethod: "In Person",
      appointmentLocation: "New Bedford",
    },

    EPSC: {
      serviceKey: "existing_client_east_providence",
      appointmentType: "East Providence In-Person Appointment",
      meetingMethod: "In Person",
      appointmentLocation: "East Providence",
    },

    ZOOM: {
      serviceKey: "existing_client_video",
      appointmentType: "Video Appointment",
      meetingMethod: "Video",
      appointmentLocation: "Zoom",
    },

    VIDEO: {
      serviceKey: "existing_client_video",
      appointmentType: "Video Appointment",
      meetingMethod: "Video",
      appointmentLocation: "Zoom",
    },

    PHONE: {
      serviceKey: "existing_client",
      appointmentType: "Phone Appointment",
      meetingMethod: "Phone",
      appointmentLocation: "Phone",
    },

    "IN HOME": {
      serviceKey: "existing_client",
      appointmentType: "In-Home Appointment",
      meetingMethod: "In Person",
      appointmentLocation: "Client's Home",
    },

    HOME: {
      serviceKey: "existing_client",
      appointmentType: "In-Home Appointment",
      meetingMethod: "In Person",
      appointmentLocation: "Client's Home",
    },
  };

  const mapping = locationMappings[locationKey];

  if (!name || !phone || !mapping) {
    return {
      detected: true,
      valid: false,
      name,
      phone,
      locationKey,
    };
  }

  return {
    detected: true,
    valid: true,
    name,
    phone,
    locationKey,
    ...mapping,
  };
}
function getDateKey(date, timeZone = "America/New_York") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const values = {};

  for (const part of parts) {
    if (part.type !== "literal") {
      values[part.type] = part.value;
    }
  }

  return `${values.year}-${values.month}-${values.day}`;
}

function normalizeText(value) {
  return asString(value).toLowerCase().replace(/\s+/g, " ");
}

async function findMatchingCalBooking({
  clientId,
  dateIndexKey,
  appointmentStart,
  customerName,
  customerEmail,
}) {
  const bookingUids = (await kv.smembers(dateIndexKey)) || [];
  const requestedStart = new Date(appointmentStart).getTime();

  for (const bookingUid of bookingUids) {
    // Google records begin with gcal:
    if (String(bookingUid).startsWith("gcal:")) {
      continue;
    }

    const booking = await kv.get(`booking:${bookingUid}`);

    if (!booking?.appointment_start) {
      continue;
    }

    const existingStart = new Date(
      booking.appointment_start
    ).getTime();

    // Allow a one-minute difference.
    const sameStart =
      Number.isFinite(existingStart) &&
      Math.abs(existingStart - requestedStart) <= 60000;

    if (!sameStart) {
      continue;
    }

    const sameEmail =
      customerEmail &&
      booking.customer_email &&
      normalizeText(customerEmail) ===
        normalizeText(booking.customer_email);

    const existingName = normalizeText(
      booking.customer_name
    );

    const incomingName = normalizeText(customerName);

    const sameName =
      incomingName &&
      existingName &&
      (incomingName === existingName ||
        incomingName.includes(existingName) ||
        existingName.includes(incomingName));

    if (sameEmail || sameName) {
      return {
        bookingUid,
        booking,
      };
    }
  }

  return null;
}

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") {
      return json(res, 405, {
        ok: false,
        error: "Method not allowed",
      });
    }

    const body = await readJsonBody(req);

    const expectedSecret =
      process.env.GOOGLE_CALENDAR_SYNC_SECRET;

    if (
      !expectedSecret ||
      asString(body.sync_secret) !== expectedSecret
    ) {
      return json(res, 401, {
        ok: false,
        error: "Unauthorized",
      });
    }

    const clientId = asString(body.client_id);
    const googleEventId = asString(body.event_id);
    const title = asString(body.title);
    const description = asString(body.description);
    const location = asString(body.location);
    const status = asString(body.status).toLowerCase();
    const appointmentStart = asString(body.start);
    const appointmentEnd = asString(body.end);
    const attendeeName = asString(body.attendee_name);
    const attendeeEmail = asString(body.attendee_email);
    const timeZone =
      asString(body.time_zone) || "America/New_York";
    // -------------------- CANCELLATION ONLY HANDLER --------------------
if (status === "cancelled" || status === "canceled") {
  if (!clientId || !googleEventId) {
    return json(res, 400, {
      ok: false,
      error: "Missing client_id or event_id",
    });
  }

  const cancellationMappingKey =
    `gcal:${clientId}:${googleEventId}:booking_uid`;

  const icalUid = asString(body.ical_uid);

  const calBookingUid = /@cal\.com$/i.test(icalUid)
    ? icalUid.replace(/@cal\.com$/i, "")
    : "";

  const mappedBookingUid = await kv.get(
    cancellationMappingKey
  );

  const manualBookingUid =
    `gcal:${clientId}:${googleEventId}`;

  const candidateUids = [
    mappedBookingUid,
    calBookingUid,
    manualBookingUid,
  ].filter(Boolean);

  let matchedUid = "";
  let matchedBooking = null;

  for (const candidateUid of new Set(candidateUids)) {
    const candidate = await kv.get(
      `booking:${candidateUid}`
    );

    if (!candidate) {
      continue;
    }

    if (asString(candidate.client_id) !== clientId) {
      continue;
    }

    if (
      candidate.google_event_id &&
      asString(candidate.google_event_id) !== googleEventId
    ) {
      continue;
    }

    matchedUid = candidateUid;
    matchedBooking = candidate;
    break;
  }

  // Never create a booking from a cancellation.
  if (!matchedBooking) {
    return json(res, 200, {
      ok: true,
      status: "ignored",
      reason: "no_existing_booking",
      event_id: googleEventId,
    });
  }

  // Preserve all existing customer and appointment information.
  const cancelledBooking = {
    ...matchedBooking,
    confirmation_status: "cancelled",
    calendar_status: "cancelled",
    google_event_id: googleEventId,
    cancelled_at:
      matchedBooking.cancelled_at ||
      new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  await kv.set(
    `booking:${matchedUid}`,
    cancelledBooking
  );

  // Remove the booking from its existing confirmation index.
  if (matchedBooking.appointment_start) {
    const originalStart = new Date(
      matchedBooking.appointment_start
    );

    if (!Number.isNaN(originalStart.getTime())) {
      const originalDateKey = getDateKey(
        originalStart,
        timeZone
      );

      await kv.srem(
        `client:${clientId}:confirmations:${originalDateKey}`,
        matchedUid
      );
    }
  }

  await kv.set(
    cancellationMappingKey,
    matchedUid
  );

  return json(res, 200, {
    ok: true,
    status: "updated",
    booking_uid: matchedUid,
    confirmation_status: "cancelled",
    matched_existing_booking: true,
  });
}
// -------------------- END CANCELLATION ONLY HANDLER --------------------

    const normalizedTitle = normalizeText(title);
const manualCalendarEvent =
  parseManualCalendarTitle(title);

const validManualCalendarEvent =
  manualCalendarEvent?.valid
    ? manualCalendarEvent
    : null;
const isWebsitePhoneAppointment =
  normalizedTitle.includes("website contact follow-up") ||
  normalizedTitle.includes("turning 65") ||
  normalizedTitle.includes("welcome to medicare");

    if (!clientId || !googleEventId || !appointmentStart) {
      return json(res, 400, {
        ok: false,
        error:
          "Missing client_id, event_id, or appointment start",
      });
    }

    const startDate = new Date(appointmentStart);

    if (Number.isNaN(startDate.getTime())) {
      return json(res, 400, {
        ok: false,
        error: "Invalid appointment start",
      });
    }
const customerName =
  manualCalendarEvent?.name ||
  extractLabeledName(description) ||
  extractName(attendeeName, title);
    
const customerEmail = extractEmail(
  body.email,
  attendeeEmail,
  description
);

const customerPhone =
  manualCalendarEvent?.phone ||
  extractPhone(
    body.phone,
    description,
    location,
    title
  );

    const appointmentDateKey = getDateKey(
      startDate,
      timeZone
    );

    const dateIndexKey =
      `client:${clientId}:confirmations:${appointmentDateKey}`;

    const mappingKey =
      `gcal:${clientId}:${googleEventId}:booking_uid`;

    let bookingUid = await kv.get(mappingKey);
    let existingBooking = null;

    if (bookingUid) {
      existingBooking = await kv.get(
        `booking:${bookingUid}`
      );
    }

    // See if cal.js already saved the same Cal.com booking.
    if (!bookingUid) {
      const match = await findMatchingCalBooking({
        clientId,
        dateIndexKey,
        appointmentStart,
        customerName,
        customerEmail,
      });

      if (match) {
        bookingUid = match.bookingUid;
        existingBooking = match.booking;
      }
    }

    // Non-Cal.com appointments use the Google event ID.
    if (!bookingUid) {
      bookingUid =
        `gcal:${clientId}:${googleEventId}`;
    }

    // Remove the appointment from its former date index
    // if Len changed the appointment date.
    if (existingBooking?.appointment_start) {
      const oldDate = getDateKey(
        new Date(existingBooking.appointment_start),
        timeZone
      );

      if (oldDate !== appointmentDateKey) {
        await kv.srem(
          `client:${clientId}:confirmations:${oldDate}`,
          bookingUid
        );
      }
    }

    const isCancelled =
      status === "cancelled" ||
      status === "canceled";

    const startChanged =
      existingBooking?.appointment_start &&
      existingBooking.appointment_start !==
        appointmentStart;

    const bookingRecord = {
      ...(existingBooking || {}),

      booking_uid: bookingUid,
      client_id: clientId,

      google_event_id: googleEventId,
      google_event_link: asString(body.html_link),
      source:
        existingBooking?.source ||
        (String(bookingUid).startsWith("gcal:")
          ? "google_calendar"
          : "cal.com"),

      customer_name:
        customerName ||
        existingBooking?.customer_name ||
        "",

      customer_phone:
        customerPhone ||
        existingBooking?.customer_phone ||
        "",

customer_email:
  customerEmail ||
  existingBooking?.customer_email ||
  "",

      appointment_start: appointmentStart,
      appointment_end: appointmentEnd,
 service_key: isWebsitePhoneAppointment
  ? "existing_client"
  : validManualCalendarEvent?.serviceKey ||
    existingBooking?.service_key ||
    "",

appointment_type: isWebsitePhoneAppointment
  ? "Phone Appointment"
  : validManualCalendarEvent?.appointmentType ||
    existingBooking?.appointment_type ||
    title ||
    "Appointment",

meeting_method: isWebsitePhoneAppointment
  ? "Phone"
  : validManualCalendarEvent?.meetingMethod ||
    existingBooking?.meeting_method ||
    "",

location:
  validManualCalendarEvent?.appointmentLocation ||
  location,
      calendar_description: description,
      calendar_status: status || "confirmed",

      confirmation_status: isCancelled
        ? "cancelled"
        : startChanged
          ? "pending"
          : existingBooking?.confirmation_status ||
            "pending",

      confirmation_attempted_at: startChanged
        ? null
        : existingBooking?.confirmation_attempted_at ||
          null,

      created_at:
        existingBooking?.created_at ||
        new Date().toISOString(),

      updated_at: new Date().toISOString(),
    };

    await kv.set(
      `booking:${bookingUid}`,
      bookingRecord
    );

    await kv.set(mappingKey, bookingUid);

    if (isCancelled) {
      await kv.srem(dateIndexKey, bookingUid);
    } else {
      await kv.sadd(dateIndexKey, bookingUid);
    }

    return json(res, 200, {
      ok: true,
      booking_uid: bookingUid,
      matched_existing_cal_booking:
        !String(bookingUid).startsWith("gcal:"),
      manual_title_detected:
  Boolean(manualCalendarEvent?.detected),

manual_title_valid:
  Boolean(validManualCalendarEvent),

manual_location_key:
  manualCalendarEvent?.locationKey || "",

manual_title_needs_review:
  Boolean(
    manualCalendarEvent?.detected &&
    !manualCalendarEvent?.valid
  ),
      phone_found: Boolean(
        bookingRecord.customer_phone
      ),
      confirmation_status:
        bookingRecord.confirmation_status,
      appointment_date: appointmentDateKey,
    });
  } catch (error) {
    console.error(
      "GOOGLE CALENDAR EVENT SYNC ERROR",
      error
    );

    return json(res, 500, {
      ok: false,
      error: "Google Calendar event sync failed",
      detail: error.message,
    });
  }
};
