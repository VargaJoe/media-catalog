"""Verb-independent grants for existing-item cover operations."""
import unittest
from datetime import datetime, timezone

from api.agent_auth import AgentAuth, AgentCredential


class CoverPermissionsTests(unittest.TestCase):
    def credential(self, *actions):
        return AgentCredential("fixture", "0" * 64, "fixture", {"game": actions},
                               datetime(2030, 1, 1, tzinfo=timezone.utc), True)

    def test_upload_and_own_receipt_use_update_grant(self):
        upload = "/api/items/12/covers/upload"
        receipt = "/api/items/12/cover-operations/01234567-89ab-cdef-0123-456789abcdef"
        for action in ("read", "create", "delete"):
            self.assertFalse(AgentAuth.permits(self.credential(action), "POST", upload))
            self.assertFalse(AgentAuth.permits(self.credential(action), "GET", receipt))
        self.assertTrue(AgentAuth.permits(self.credential("update"), "POST", upload))
        self.assertTrue(AgentAuth.permits(self.credential("update"), "GET", receipt))
        self.assertFalse(AgentAuth.permits(self.credential("update"), "PUT", upload))

    def test_image_read_is_item_scoped_and_old_mutations_remain_separate(self):
        reader = self.credential("read")
        for route in ("/api/items/12/covers", "/api/items/12/covers/legacy-123abc/content"):
            self.assertTrue(AgentAuth.permits(reader, "GET", route))
            self.assertFalse(AgentAuth.permits(self.credential("update"), "GET", route))
        for method, route in (("GET", "/media/covers/fixture.png"),
                              ("POST", "/api/upload-cover"),
                              ("POST", "/api/items/12/covers"),
                              ("POST", "/api/book-search/cover"),
                              ("GET", "/api/items/12/cover-operations/invalid/path")):
            self.assertFalse(AgentAuth.permits(self.credential("read", "update"), method, route))


if __name__ == "__main__":
    unittest.main()
