import psycopg

from .conftest import Seed, as_user


def test_personal_launch(conn: psycopg.Connection, seed: Seed) -> None:
    t = seed.a
    uid = t.users["admin"]
    cid = t.rows["campaigns"]
    for actor in [t.users["owner"], uid]:
        with as_user(
            conn,
            actor,
            t.id,
            setup=[
                f"insert into app.gmail_accounts values ('{t.id}','{uid}','example@gmail.com','test','test')",
                f"update public.campaigns set gmail_email='example@gmail.com',gmail_owner='{uid}' where id='{cid}'",
                f"update public.leads set status='ready' where campaign_id='{cid}'",
            ],
        ):
            result = conn.execute("select app.gmail_launch(%s,'launch')", [cid]).fetchone()
            assert result == (actor == uid,)
            if actor == uid:
                assert conn.execute("select app.gmail_launch(%s,'launch')", [cid]).fetchone() == (False,)
                assert conn.execute("select app.gmail_launch(%s,'pause')", [cid]).fetchone() == (True,)
                assert conn.execute("select app.gmail_launch(%s,'resume')", [cid]).fetchone() == (True,)
