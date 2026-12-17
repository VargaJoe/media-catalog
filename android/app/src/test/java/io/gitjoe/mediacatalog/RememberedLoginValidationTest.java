package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import org.junit.Test;

public class RememberedLoginValidationTest {
    private void rejectedServer(String server, boolean debug) throws Exception {
        try {
            RememberedLoginValidation.server(server, debug);
            fail("Unsafe server was accepted");
        } catch (RememberedLoginException error) {
            assertEquals("REMEMBER_INVALID_SERVER", error.code);
            if (server != null && server.contains("sensitive")) assertFalse(error.getMessage().contains("sensitive"));
        }
    }

    @Test public void preservesExactCanonicalPrefixAndEncodedPath() throws Exception {
        for (String server : new String[]{"https://catalog.example", "https://catalog.example:8443/library",
                "https://catalog.example/catalog%20one", "https://xn--rks-ela.example/books/%C3%A1",
                "https://[::1]/catalog", "https://catalog.example/path/"}) {
            assertSame(server, RememberedLoginValidation.server(server, false));
        }
    }

    @Test public void httpIsOnlyForExactDebugLoopbackHosts() throws Exception {
        for (String host : new String[]{"localhost", "127.0.0.1", "[::1]"}) {
            String server = "http://" + host + ":18787/catalog";
            assertEquals(server, RememberedLoginValidation.server(server, true));
            rejectedServer(server, false);
        }
        for (String host : new String[]{"catalog.example", "localhost.attacker.test", "127.0.0.2", "[::ffff:127.0.0.1]"}) {
            rejectedServer("http://" + host, true);
        }
    }

    @Test public void rejectsMalformedAndCredentialBearingServerWithoutEcho() throws Exception {
        for (String server : new String[]{null, "", " https://catalog.example", "https://catalog.example ",
                "https://catalog.example\n", "HTTPS://catalog.example", "javascript:alert(1)", "file:///tmp/catalog",
                "//catalog.example", "https://", "https:///catalog.example", "https://catalog.example:0",
                "https://catalog.example:65536", "https://catalog.example:-2", "https://catalog.example:abc",
                "https://sensitive-user:sensitive-password@catalog.example", "https://@catalog.example",
                "https://catalog.example?", "https://catalog.example?password=sensitive-password",
                "https://catalog.example#", "https://catalog.example#sensitive-password",
                "https://catalog.example\\other", "https://catalog.example/a b", "https://catalog.example/%"}) {
            rejectedServer(server, true);
        }
        rejectedServer("https://catalog.example/" + "x".repeat(4096), true);
    }

    @Test public void passwordBoundsUseUnicodeCharactersWithoutChangingSecret() throws Exception {
        for (String password : new String[]{"a", "  keep spaces  ", "Árvíztűrő tükörfúrógép", "x".repeat(1024), "😀".repeat(1024)}) {
            RememberedLoginValidation.password(password);
        }
        for (String password : new String[]{null, "", "  \t\n", "\u00a0\u2003", "x".repeat(1025), "😀".repeat(1025),
                "\ud800", "\udc00", "x\ud800y"}) {
            try {
                RememberedLoginValidation.password(password);
                fail("Invalid password was accepted");
            } catch (RememberedLoginException error) {
                assertEquals("REMEMBER_INVALID_PASSWORD", error.code);
                assertFalse(error.getMessage().contains("xxxxx"));
            }
        }
    }
}
