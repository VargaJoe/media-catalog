package io.gitjoe.mediacatalog;

/** Only fixed, safe messages cross the bridge; never attach a crypto exception or input. */
final class RememberedLoginException extends Exception {
    final String code;

    RememberedLoginException(String code, String message) {
        super(message);
        this.code = code;
    }

    static RememberedLoginException unavailable() {
        return new RememberedLoginException("REMEMBER_STORAGE_UNAVAILABLE",
            "Secure sign-in storage is unavailable. Sign in manually and try again.");
    }

    static RememberedLoginException invalidStoredLogin() {
        return new RememberedLoginException("REMEMBER_STORED_LOGIN_INVALID",
            "The remembered sign-in cannot be opened. Forget it and sign in again.");
    }
}
