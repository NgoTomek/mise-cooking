"""Container entry point. Cloud credentials come from the service identity."""
import os

import uvicorn


if __name__ == "__main__":
    if not os.getenv("MISE_ACCESS_TOKEN"):
        raise SystemExit("Set MISE_ACCESS_TOKEN before starting the hosted service.")
    port = int(os.getenv("PORT", "8080"))
    if not 1 <= port <= 65535:
        raise SystemExit("PORT must be between 1 and 65535.")
    uvicorn.run("server:app", host="0.0.0.0", port=port, access_log=False)
