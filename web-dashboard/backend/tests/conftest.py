import os

# settings are read on import and refuse to load without a key
os.environ.setdefault("GEMINI_API_KEY", "test")
