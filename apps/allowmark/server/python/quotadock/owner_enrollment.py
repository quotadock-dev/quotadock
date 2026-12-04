"""빈 설치 환경에서 최초 소유자 후보 한 명을 비관리자 계정으로 준비합니다.

비공개 터미널에서 실행: python -m quotadock.owner_enrollment 사용자이름
미리 적용한 DB 스키마, DATABASE_URL과 서비스에 설정된 MFA 키가 필요합니다.
비밀번호 입력과 한 번만 표시하는 비밀번호 복구 코드는 /dev/tty만 사용합니다.
녹화·기록 중인 터미널이나 에이전트가 출력을 수집하는 셸에서 실행하지 마세요.

이 명령은 관리자 권한 부여, 법적 동의 기록, 인증 앱 등록을 하지 않습니다.
본인이 /admin에서 로그인하고 본인 인증 앱의 MFA를 확인해야 합니다.
그 뒤에만 운영자가 기존 UUID 기반 최초 관리자 지정 명령을 실행할 수 있습니다.
공개 가입·키 보관·결제·법적 준비 상태는 계속 닫아 두세요.
"""
import argparse
import asyncio
from getpass import GetPassWarning, getpass
import os
import secrets
import sys
from uuid import uuid4
import warnings

from .app import digest
from .operators import management_lock
from .runtime import close_pool, create_pool, transaction
from .security import Security
from .web import Passwords, password, username


async def prepare_owner(pool, name, plain, security):
    """Return UUID and private recovery codes only after a successful commit.

    Trusted offline entry, not an HTTP signup service. No replacement, reset or
    retry: callers must inspect nonsecret state after an ambiguous commit.
    """
    security.configured()
    name, plain = username(name), password(plain)
    encoded = await Passwords().run(plain, hashing=True)
    user_id, generation = uuid4(), uuid4()
    codes = [secrets.token_urlsafe(24) for _ in range(10)]
    async with transaction(pool) as c:
        await management_lock(c)
        # Ordinary web/native identity inserts do not take the advisory lock.
        # Wait for those writers, then check emptiness in a new SQL snapshot.
        await c.execute('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE')
        if await c.fetchval('''SELECT EXISTS(SELECT 1 FROM users)
            OR EXISTS(SELECT 1 FROM support_operators)
            OR EXISTS(SELECT 1 FROM support_operator_audit)'''):
            raise ValueError('owner preparation requires an unused empty installation')
        await c.execute('''INSERT INTO users(id,consent,background_collection,history_storage)
            VALUES($1,$2,false,false)''', user_id,
            {'quotaStorage': False, 'collectorProcessing': False})
        await c.execute('''INSERT INTO web_credentials
            (user_id,username,password_hash,generation,terms_version,accepted_at,quota_storage,collector_processing)
            VALUES($1,$2,$3,$4,'',NULL,false,false)''', user_id, name, encoded, generation)
        await c.executemany('INSERT INTO web_password_recovery(user_id,hash) VALUES($1,$2)',
                            [(user_id, digest(code)) for code in codes])
    return user_id, codes


async def run(url, name, plain, security):
    pool = await create_pool(url, max_size=1)
    try:
        return await prepare_owner(pool, name, plain, security)
    finally:
        await close_pool(pool)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('username', metavar='사용자이름', help='최초 소유자 후보의 사용자 이름')
    args = parser.parse_args(argv)
    try:
        # Open and verify the private input/output channel BEFORE any DB access.
        # Never fall back to stdin, stdout or an echoing getpass implementation.
        # getpass opens the controlling TTY itself for input; an output-only
        # stream avoids BufferedRandom's seek requirement on terminal devices.
        with open('/dev/tty', 'w', encoding='utf-8', buffering=1) as tty:
            if not tty.isatty():
                raise ValueError('controlling terminal required')
            url = os.environ.get('DATABASE_URL')
            if not url:
                raise ValueError('database configuration required')
            security = Security()
            security.configured()
            name = username(args.username)
            inherited_stdin = sys.stdin
            try:
                # If getpass cannot reopen /dev/tty, its stdin fallback must
                # fail on this output-only stream, not read inherited input.
                sys.stdin = tty
                with warnings.catch_warnings():
                    warnings.simplefilter('error', GetPassWarning)
                    plain = password(getpass('소유자 비밀번호: ', stream=tty))
                    if getpass('소유자 비밀번호 확인: ', stream=tty) != plain:
                        raise ValueError('passwords do not match')
            finally:
                sys.stdin = inherited_stdin
            user_id, codes = asyncio.run(run(url, name, plain, security))
            print(f'소유자 후보 준비 완료: {user_id} (관리자 권한 없음).', flush=True)
            tty.write('비밀번호 복구 코드 — 비공개로 보관하세요. MFA 복구 코드와 다릅니다:\n')
            tty.write('\n'.join(codes) + '\n')
            tty.write('/admin에서 로그인하고 본인 인증 앱의 MFA를 확인한 뒤 UUID로 최초 관리자 지정을 진행하세요.\n')
            tty.flush()
        return 0
    except (Exception, KeyboardInterrupt):
        # Errors may contain database credentials or an ambiguous commit result.
        sys.stderr.write('소유자 후보 준비를 완료하지 못했습니다. 다시 시도하기 전에 비공개로 상태를 확인하세요.\n')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
