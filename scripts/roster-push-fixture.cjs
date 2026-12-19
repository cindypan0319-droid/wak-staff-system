// Loaded only by the local Next test process. No external push or staff device is used.
const https = require("node:https");
const { EventEmitter } = require("node:events");
const { syncBuiltinESMExports } = require("node:module");
if (process.env.NEXT_PUBLIC_SUPABASE_URL !== "http://127.0.0.1:4273" ||
    process.env.SUPABASE_SERVICE_ROLE_KEY !== "fixture-only-server") throw new Error("Fixture only");
https.request = (options, callback) => {
  if (options.hostname !== "fcm.googleapis.com" || !options.path.startsWith("/test-wak/"))
    throw new Error("Unexpected external request");
  const request = new EventEmitter();
  const chunks=[];
  request.write = chunk => chunks.push(chunk);
  request.end = () => {
    const response = new EventEmitter();
    const headers = Object.fromEntries(Object.entries(options.headers).map(([k,v])=>[k.toLowerCase(),v]));
    const valid = options.method==="POST" && headers["content-encoding"]==="aes128gcm" &&
      headers.authorization?.startsWith("vapid ") && Buffer.concat(chunks).length>100;
    response.statusCode = !valid ? 400 : options.path.endsWith("/gone") ? 410 : 201;
    response.headers={};
    callback(response);
    process.nextTick(()=>response.emit("end"));
  };
  return request;
};
syncBuiltinESMExports();
