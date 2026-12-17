"""Prompt for the owner's password and emit its PBKDF2 environment assignment.

Run: python scripts/set_owner_password.py
Copy the output into your private .env file, then restart the server.
The password is never accepted as a command-line argument or written to disk.
"""
import getpass
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from api.auth import hash_password


def main():
    password = getpass.getpass("Owner password (at least 12 characters): ")
    if len(password) < 12:
        raise SystemExit("Use a password with at least 12 characters.")
    if password != getpass.getpass("Confirm owner password: "):
        raise SystemExit("Passwords do not match.")
    print("MEDIA_CATALOG_PASSWORD_HASH='" + hash_password(password) + "'")


if __name__ == "__main__":
    main()
