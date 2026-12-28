"""Exercise two cookie jars and the legacy handlers in memory, with dummy data."""

from __future__ import annotations

import json
import secrets
from unittest import TestCase
from unittest.mock import Mock

from jupyter_server.auth import authorized, passwd
from jupyter_server.auth.identity import PasswordIdentityProvider
from jupyter_server_nbmodel.execution_stack import ExecutionStack
from jupyter_server_nbmodel.handlers import ExecuteHandler, RequestHandler
from tools.phase0.phase0_baseline import KERNEL, main, wait_for
from tornado import httputil, web

BASE = "/probe/"
API = f"api/kernels/{KERNEL}/"


class Profile:
    def __init__(self, app):
        self.app = app
        self.cookies = {}
        self.username = None

    def request(self, cls, method, route, *, xsrf=True, **kwargs):
        headers = httputil.HTTPHeaders({"Host": "localhost"})
        headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        if xsrf and "_xsrf" in self.cookies:
            headers["X-XSRFToken"] = self.cookies["_xsrf"]
        req = httputil.HTTPServerRequest(
            start_line=httputil.RequestStartLine(method, BASE + route, "HTTP/1.1"),
            headers=headers,
            connection=Mock(),
        )
        handler = cls(self.app, req, **kwargs)
        handler._transforms = []  # No HTTP connection or compression.
        return handler

    async def login(self, secret):
        cls = self.app.settings["identity_provider"].login_handler_class
        page = self.request(cls, "GET", "login")
        await page.prepare()
        self.cookies["_xsrf"] = page.xsrf_token.decode()
        form = self.request(cls, "POST", "login")
        form.request.arguments = {"password": [secret.encode()]}
        await form.prepare()
        form.post()
        assert form.get_status() == 302
        self.username = form.current_user.username
        self.cookies.update({k: v.coded_value for k, v in form._new_cookie.items()})

    async def api(self, stack, method, uid=None, **kwargs):
        route = "requests/" + uid if uid else "execute"
        handler = self.request(
            RequestHandler if uid else ExecuteHandler,
            method,
            API + route,
            name="jupyter_server_nbmodel",
            execution_stack=stack,
            **kwargs,
        )
        await handler.prepare()
        assert handler.current_user.username == self.username
        return handler


def response(handler, status):
    assert handler.get_status() == status
    chunk = handler.request.connection.write_headers.call_args.args[2]
    return json.loads(chunk)


async def scenario(client, password):
    secret = secrets.token_hex(32)
    provider = PasswordIdentityProvider(
        token="" if password else secret, hashed_password=passwd(secret) if password else ""
    )
    policy = Mock()
    policy.is_authorized.return_value = True
    app = web.Application(
        cookie_secret=secrets.token_bytes(32),
        base_url=BASE,
        identity_provider=provider,
        xsrf_cookies=True,
        local_hostnames=["localhost"],
        kernel_manager={KERNEL: client},
        jupyter_server_nbmodel=Mock(),
        authorizer=policy,
        login_url=BASE + "login",
    )
    first, second = Profile(app), Profile(app)
    await first.login(secret)
    await second.login(secret)
    assert first.username != second.username
    stack = ExecutionStack(client, resolver=None)
    client.order.clear()
    client.release.clear()
    client.started.clear()
    ids = []
    try:
        for label in "ABC":
            handler = await first.api(stack, "POST")
            handler.request.body = json.dumps(
                {
                    "metadata": {"cell_id": label},
                    "code": f"record({label!r})" + ("\nbarrier()" if label == "A" else ""),
                }
            ).encode()
            await handler.post(KERNEL)
            accepted = response(handler, 202)
            assert not accepted["request_url"].startswith(BASE)
            ids.append(accepted["request_id"])
            if label == "A":
                await wait_for(client.started.is_set)
        listing = await second.api(stack, "GET")
        listing.get(KERNEL)
        assert [r["request_id"] for r in response(listing, 200)["requests"]] == ids
        with TestCase().assertRaises(web.HTTPError) as caught:
            await second.api(stack, "DELETE", ids[1], xsrf=False)
        assert caught.exception.status_code == 403
        delete = await second.api(stack, "DELETE", ids[1])
        await delete.delete(KERNEL, ids[1])
        assert delete.get_status() == 204
        assert [r["request_id"] for r in stack.pending(KERNEL)] == [ids[0], ids[2]]
        client.release.set()
        await wait_for(lambda: not stack.pending(KERNEL))
        assert client.order == ["A", "C"] and not client.interrupts
        for uid, status in zip(ids, (200, 500, 200), strict=True):
            result = await second.api(stack, "GET", uid)
            result.get(KERNEL, uid)
            assert response(result, status)["request_id"] == uid
        policy.is_authorized.assert_not_called()
        # Check the configured authorizer independently on an empty fixture.
        policy.is_authorized.return_value = False
        guard = authorized(action="execute", resource="kernels")(lambda handler: None)
        with TestCase().assertRaises(web.HTTPError) as denied:
            await guard(listing)
        assert denied.exception.status_code == 403
        policy.is_authorized.assert_called_once()
        return dict(
            distinct_users=True,
            missing_xsrf=403,
            valid_delete=204,
            executed=client.order.copy(),
            legacy_policy_calls=0,
            guard_control=403,
            request_url_includes_base=False,
        )
    finally:
        client.release.set()
        await stack.dispose()


async def probe(client):
    return {mode: await scenario(client, mode == "password") for mode in ("token", "password")}


if __name__ == "__main__":
    main(probe)
