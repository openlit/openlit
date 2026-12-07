# pylint: disable=missing-class-docstring, missing-function-docstring, too-few-public-methods
"""`openlit.get_prompt` must send the request body the Prompt Hub API reads."""

from unittest import mock

import openlit


class _Response:
    def raise_for_status(self):
        return None

    def json(self):
        return {"err": None, "res": {"promptId": "p-1"}}


def _sent_payload(**kwargs):
    with mock.patch("openlit.requests.post", return_value=_Response()) as post:
        openlit.get_prompt(url="http://openlit.test", api_key="test-key", **kwargs)
    post.assert_called_once()
    return post.call_args.kwargs["json"]


class TestGetPromptPayload:
    def test_prompt_id_is_sent_as_id(self):
        payload = _sent_payload(prompt_id="88c4cbcd-87f9-4957-a37b-b41066e17471")

        # /api/prompt/get-compiled reads the prompt ID from `id`.
        assert payload["id"] == "88c4cbcd-87f9-4957-a37b-b41066e17471"
        assert "promptId" not in payload

    def test_name_only_request_has_no_id(self):
        payload = _sent_payload(name="greeting", version="1.0.0")

        assert payload["name"] == "greeting"
        assert payload["version"] == "1.0.0"
        assert "id" not in payload
