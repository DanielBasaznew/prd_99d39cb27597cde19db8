import { createApp } from "./app.js";

const stateDir = process.env.PRODUCT_STATE_DIR || "./state";
const port = Number(process.env.PORT ?? 3000);
const { server } = createApp({ stateDir });
server.listen(port, "127.0.0.1", () => {
  console.log(`listening on 127.0.0.1:${server.address().port}`);
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
