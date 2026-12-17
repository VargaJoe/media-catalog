"""Start the optional external-agent MCP bridge over stdio."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from infrastructure.catalog_mcp import main


if __name__ == "__main__":
    main()
