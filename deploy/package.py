"""Package only the installable plugin and its licenses."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
from hashlib import sha256
import json
import os

os.chdir(Path(__file__).resolve().parents[1])
manifest = json.loads(Path('manifest.json').read_text())
version = manifest['version']
package = json.loads(Path('package.json').read_text())
lock = json.loads(Path('package-lock.json').read_text())
versions = json.loads(Path('versions.json').read_text())
if manifest['id'] != 'private-ink' or package['name'] != manifest['id']:
    raise ValueError('Unexpected plugin identity')
if not (version == package['version'] == lock['version'] == lock['packages']['']['version']
        and versions.get(version) == manifest['minAppVersion']):
    raise ValueError('Inconsistent plugin versions or minimum Obsidian version')
code = Path('main.js').read_text().lower()
for forbidden in ('pickpen.net', 'pickpen.cn', 'skill-chat.cn'):
    if forbidden in code:
        raise ValueError('Unexpected embedded endpoint: ' + forbidden)
Path('dist').mkdir(exist_ok=True)
dest = Path('dist') / f"private-ink-{manifest['version']}.zip"
notices = Path('THIRD_PARTY_NOTICES.md').read_text()
notices += '\n\n## Buf Technologies, Inc. (2021-2026) and Connect Authors (2021-2026)\n\n'
notices += Path('node_modules/typescript/LICENSE.txt').read_text()
notices += '\n\n## Protobuf varint\n\n'
notices += Path('node_modules/@bufbuild/protobuf/dist/esm/wire/varint.js').read_text().split('/**')[0]
notices += '\n\n## jsdiff\n\n' + Path('node_modules/diff/LICENSE').read_text()
with ZipFile(dest, 'w', ZIP_DEFLATED) as archive:
    # Stable entry order, permissions and timestamps across clean builds.
    for f in ['manifest.json', 'main.js', 'styles.css', 'LICENSE', 'THIRD_PARTY_NOTICES.md']:
        entry = ZipInfo('private-ink/' + f)
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        data = notices.encode('utf-8') if f == 'THIRD_PARTY_NOTICES.md' else Path(f).read_bytes()
        archive.writestr(entry, data, compress_type=ZIP_DEFLATED)
with ZipFile(dest) as archive:
    assert archive.testzip() is None
    assert archive.read('private-ink/main.js') == Path('main.js').read_bytes()
print(sha256(dest.read_bytes()).hexdigest(), dest)
