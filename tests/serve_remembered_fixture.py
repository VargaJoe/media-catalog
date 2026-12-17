"""Disposable real auth for many controlled login lifecycle cases in one run."""
from serve_remote_fixture import main

if __name__ == "__main__":
    main(login_limit=100)
