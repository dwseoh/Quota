# quota architecture sandbox backend

fastapi server that handles the architecture sandbox logic. basically does rag for design help and calculates the infra costs.

## setup

1. `python -m venv venv && source venv/bin/activate`
2. `pip install -r requirements.txt`
3. `cp .env.example .env` (add `GEMINI_API_KEY`)
4. `python -m app.main`

runs at `localhost:8000`. docs at `/docs`.

## settings

- `CHAT_LIMIT_PER_HOUR`: chat messages each visitor can send per hour, 20 by default. each deploy resets it to the value in `deploy.sh` or `cloudbuild.yaml`.
- `CORS_ORIGINS`: sites allowed to call the backend, separated by commas. `deploy.sh` and `cloudbuild.yaml` set it for production.

## tests

1. `pip install -r requirements-dev.txt`
2. `python -m pytest`

## core stuff

- **rag** (`app/services/rag_service.py`): langchain + faiss for technical docs.
- **arch** (`app/services/architecture_service.py`): handles the node/edge schema.
- **costs** (`app/services/cost_calculator.py`): the pricing engine logic.

## endpoints

- `post /api/chat`: just talking to the ai architect.
- `post /api/chat/implement`: when the ai actually changes the graph.
- `get /health`: check if it's alive.
