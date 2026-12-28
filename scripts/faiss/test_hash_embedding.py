import hashlib
import runpy
import unittest
from pathlib import Path

import numpy as np


class HashEmbeddingTest(unittest.TestCase):
    def test_vectors_match_existing_index_format(self):
        root = Path(__file__).resolve().parents[2]
        for path in (
            "packages/remnic-core/scripts/faiss_index.py",
            "packages/plugin-openclaw/scripts/faiss_index.py",
            "scripts/faiss_index.py",
        ):
            embed = runpy.run_path(str(root / path))["embed_with_hash"]
            for texts in ([], [""], ["meeting notes", "café → 東京", "a\nb\0c"]):
                with self.subTest(path=path, texts=texts):
                    expected = np.empty((len(texts), 128), dtype="float32")
                    for row, text in enumerate(texts):
                        digest = hashlib.sha256(text.encode("utf-8")).digest()
                        expected[row] = [byte / 255.0 - 0.5 for byte in digest * 4]
                    actual = embed(texts, np)
                    self.assertEqual(actual.dtype, expected.dtype)
                    self.assertTrue(actual.flags.c_contiguous)
                    np.testing.assert_array_equal(actual.view(np.uint32), expected.view(np.uint32))
