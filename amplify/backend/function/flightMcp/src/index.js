import got from 'got';
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { IATAToICAO } from './airlineCodes.js';

const tripItFlightsClient = got.extend({
  prefixUrl: "https://2fd2lzqzzi.execute-api.us-east-1.amazonaws.com/dev/"
})

const flightAwareClient = got.extend({
  prefixUrl: "https://nvnzphrpn2.execute-api.us-east-1.amazonaws.com/dev/"
})

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function tripItDateObjectToIso (tripItDateObject) {
  return tripItDateObject["date"] + "T" + tripItDateObject["time"] + tripItDateObject["utc_offset"]
}

function toLocalIso (utcString, timeZone) {
  const date = new Date(utcString);
  // The sv-SE locale formats as "YYYY-MM-DD HH:mm:ss"
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" }).format(date);
  // longOffset is "GMT-05:00", or only "GMT" when the offset is zero
  const offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(date)
    .find((part) => part.type === "timeZoneName").value.slice(3) || "+00:00";

  return local.replace(" ", "T") + offset;
}

function getIdent (segment) {
  const airlineCode = segment["marketing_airline_code"];
  return `${IATAToICAO[airlineCode] ?? airlineCode}${segment["marketing_flight_number"]}`;
}

function mapSegment (segment) {
  const status = segment["Status"];

  return {
    flight: `${segment["marketing_airline_code"]} ${segment["marketing_flight_number"]}`,
    airline: segment["marketing_airline"],
    from: {
      code: segment["start_airport_code"],
      city: segment["start_city_name"],
      terminal: status["departure_terminal"] ?? null,
      gate: status["departure_gate"] ?? null
    },
    to: {
      code: segment["end_airport_code"],
      city: segment["end_city_name"],
      terminal: status["arrival_terminal"] ?? null,
      gate: status["arrival_gate"] ?? null,
      baggage_claim: status["baggage_claim"] ?? null
    },
    departure: {
      scheduled: tripItDateObjectToIso(status["ScheduledDepartureDateTime"] ?? segment["StartDateTime"]),
      estimated: status["EstimatedDepartureDateTime"] ? tripItDateObjectToIso(status["EstimatedDepartureDateTime"]) : null
    },
    arrival: {
      scheduled: tripItDateObjectToIso(status["ScheduledArrivalDateTime"] ?? segment["EndDateTime"]),
      estimated: status["EstimatedArrivalDateTime"] ? tripItDateObjectToIso(status["EstimatedArrivalDateTime"]) : null
    },
    status: "Scheduled",
    status_source: "tripit"
  };
}

function enrichWithFlightAware (flight, fa) {
  const originTimezone = fa.origin.timezone;
  const destinationTimezone = fa.destination.timezone;

  return {
    ...flight,
    from: {
      ...flight.from,
      terminal: fa.terminal_origin || flight.from.terminal,
      gate: fa.gate_origin || flight.from.gate
    },
    to: {
      ...flight.to,
      terminal: fa.terminal_destination || flight.to.terminal,
      gate: fa.gate_destination || flight.to.gate,
      baggage_claim: fa.baggage_claim || flight.to.baggage_claim
    },
    departure: {
      scheduled: toLocalIso(fa.scheduled_out, originTimezone),
      estimated: toLocalIso(fa.actual_out ?? fa.estimated_out ?? fa.scheduled_out, originTimezone)
    },
    arrival: {
      scheduled: toLocalIso(fa.scheduled_in, destinationTimezone),
      estimated: toLocalIso(fa.actual_in ?? fa.estimated_in ?? fa.scheduled_in, destinationTimezone)
    },
    status: fa.status,
    status_source: "flightaware"
  };
}

async function getFlight (segment) {
  const flight = mapSegment(segment);
  const departure = new Date(flight.departure.estimated ?? flight.departure.scheduled);

  if (departure - Date.now() >= ONE_DAY_MS) {
    return flight;
  }

  try {
    const fa = await flightAwareClient.get(`flightaware/details/${getIdent(segment)}`, {
      searchParams: {
        start: new Date(flight.departure.scheduled).toISOString(),
        end: new Date(flight.arrival.scheduled).toISOString()
      }
    }).json();

    return enrichWithFlightAware(flight, fa);
  } catch (error) {
    console.error(`FlightAware lookup failed for ${flight.flight}:`, error.message);
    return flight;
  }
}

function createServer () {
  const server = new McpServer({ name: "flight-info", version: "1.0.0" });

  server.registerTool("get_my_flights", {
    title: "Get my flights",
    description:
      "Get Jonathan's upcoming flights, and flights that landed in the last 6 hours, in departure order. " +
      "All times are local to the airport and include the UTC offset. " +
      "'estimated' is the latest known time, or the actual time after the event; null means that no live time is available. " +
      "When status_source is 'flightaware', the status is live. " +
      "When it is 'tripit', the data is from the reservation only and the status is not live.",
    annotations: { readOnlyHint: true }
  }, async () => {
    const segments = await tripItFlightsClient.get("tripit/flights/all").json();
    const flights = await Promise.all(segments.map(getFlight));

    return { content: [{ type: "text", text: JSON.stringify({ flights }) }] };
  });

  return server;
}

/**
 * @type {import('@types/aws-lambda').APIGatewayProxyHandler}
 */
const handler = async (event) => {
    console.log(`EVENT: ${JSON.stringify(event)}`);

    // A GET opens an SSE stream, which would hold the Lambda open until it times out
    if (event.httpMethod !== "POST") {
      return {
        statusCode: 405,
        headers: { "Allow": "POST" },
        body: ""
      };
    }

    // The SDK does not let a stateless transport be used for more than one request
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await createServer().connect(transport);

    const response = await transport.handleRequest(new Request(`https://${event.headers.Host}${event.path}`, {
      method: "POST",
      headers: event.headers,
      body: event.body
    }));

    return {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    };
};

export {handler};
