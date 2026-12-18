// Tiny local server for trying the app on this computer, or on a phone on
// the same Wi-Fi:  node .serve.cjs   then open http://localhost:8000
// (or http://<this computer's IP>:8000 on the phone).
// Only serves the app's own files: no dot-files/folders (.git etc.) and
// nothing outside this folder. Query strings like ?test are ignored for
// finding the file, same as on GitHub Pages.
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = __dirname;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
  catch (e) { res.writeHead(400); res.end("Bad request"); return; }
  if (urlPath.endsWith("/")) urlPath += "index.html";

  const filePath = path.resolve(root, "." + urlPath);
  const rel = path.relative(root, filePath);
  const insideRoot = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  const hidden = rel.split(path.sep).some((part) => part.startsWith("."));
  if (!insideRoot || hidden) { res.writeHead(404); res.end("Not found"); return; }

  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end("Not found"); return; }
    res.writeHead(200, { "Content-Type": types[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
}).listen(8000, "0.0.0.0", () => console.log("Serving on http://localhost:8000 (and this computer's IP on port 8000)"));
