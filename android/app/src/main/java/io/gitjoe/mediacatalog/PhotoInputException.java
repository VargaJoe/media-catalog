package io.gitjoe.mediacatalog;

/** Safe, actionable errors; source URIs, photo bytes and SDK diagnostics stay private. */
final class PhotoInputException extends Exception {
    final String code;

    PhotoInputException(String code, String message) {
        super(message);
        this.code = code;
    }
}
