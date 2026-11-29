import got from 'got';
import { SSMClient, GetParametersCommand } from "@aws-sdk/client-ssm";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

const s3Client = new S3Client();
const cacheKey = "tripit-flights.json";

const client = new SSMClient();
const command = new GetParametersCommand({
  Names: [`tripit_username`,`tripit_password`].map(secretName => process.env[secretName]),
  WithDecryption: true,
});
const {Parameters} = await client.send(command);

// Parameters will be of the form { Name: 'secretName', Value: 'secretValue', ... }[]

const secrets = Parameters.reduce((acc, val) => {
  let {Name, Value} = val;
  return {...acc, [Name]: Value}
}, {})

const tripItClient = got.extend({
  prefixUrl: "https://api.tripit.com/v1/",
  username: secrets[process.env.tripit_username],
  password: secrets[process.env.tripit_password]
})

function removeDuplicateSegments (segments) {
  const segmentMap = {};

  for(const segment of segments) {
    segmentMap[JSON.stringify(segment)] = segment
  }

  return Object.values(segmentMap);
}

function tripItDateObjectToDate (tripItDateObject) {
  return new Date(tripItDateObject["date"] + "T" + tripItDateObject["time"]+tripItDateObject["utc_offset"])
}

function extractAirObjects(tripItData) {
  const airObjects = [];

  if (Array.isArray(tripItData["AirObject"])) {
    for(const airObject of tripItData["AirObject"]) {
      airObjects.push(airObject)
    }
  } else {
    airObjects.push(tripItData["AirObject"])
  }

  return airObjects;
}

/**
 * @type {import('@types/aws-lambda').APIGatewayProxyHandler}
 */
const handler = async (event) => {
    console.log(`EVENT: ${JSON.stringify(event)}`);

    if (event.pathParameters.objectId === "cached") {
      const cachedObject = await s3Client.send(new GetObjectCommand({
        Bucket: process.env.CACHE_BUCKET,
        Key: cacheKey
      }));

      return response(await cachedObject.Body.transformToString());
    }

    const [data, pastData] = await Promise.all([
      tripItClient.get('list/object/type/air?format=json').json(),
      tripItClient.get('list/object/type/air/past/true?format=json').json()
    ]);

    console.log(data);
    console.log(pastData)

    const airObjects = extractAirObjects(data).concat(extractAirObjects(pastData));

    const segments = []
    
    for (const airObject of airObjects) {
      if (Array.isArray(airObject["Segment"])) {
        for(const segment of airObject["Segment"]) {
          segments.push(segment)
        }
      } else {
        segments.push(airObject["Segment"])
      }
    }

    const deduplicatedSegments = removeDuplicateSegments(segments)

    console.log(deduplicatedSegments);
    
    deduplicatedSegments.sort((a, b) => {
      const timeA = tripItDateObjectToDate(a["StartDateTime"]);
      const timeB = tripItDateObjectToDate(b["StartDateTime"]);
      
      return timeA - timeB;
    });
    
    console.log(deduplicatedSegments);

    const filteredSegments = deduplicatedSegments.filter((segment) => {
      let arrivalTime;

      if (segment["Status"]["EstimatedArrivalDateTime"] != undefined) {
        arrivalTime = tripItDateObjectToDate(segment["Status"]["EstimatedArrivalDateTime"])
      } else if (segment["Status"]["ScheduledArrivalDateTime"] != undefined) {
        arrivalTime = tripItDateObjectToDate(segment["Status"]["ScheduledArrivalDateTime"])
      } else {
        arrivalTime = tripItDateObjectToDate(segment["EndDateTime"])
      }

      const cutoff = new Date();
      cutoff.setHours(cutoff.getHours() - 6);

      return arrivalTime >= cutoff;
    })



    console.log(filteredSegments);

    const body = JSON.stringify(filteredSegments);

    await s3Client.send(new PutObjectCommand({
      Bucket: process.env.CACHE_BUCKET,
      Key: cacheKey,
      Body: body,
      ContentType: "application/json"
    }));

    return response(body);
};

function response(body) {
  return {
    statusCode: 200,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*"
    },
    body: body,
  };
}

export {handler};
