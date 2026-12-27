"""Disposable game UI HTTP fixture; inherited agent configuration is disabled."""
import os

from serve_remote_fixture import main


if __name__ == "__main__":
    os.environ["MEDIA_CATALOG_AGENT_CREDENTIALS_FILE"] = ""
    main(login_limit=40)
