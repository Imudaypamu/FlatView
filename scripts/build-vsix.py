#!/usr/bin/env python3
"""Build flat-table-viewer-<version>.vsix with the Python standard library only (no network, no npm)."""
import fnmatch, html, json, pathlib, zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
pkg = json.loads((ROOT / "package.json").read_text("utf-8"))
ignore = [l.strip() for l in (ROOT / ".vscodeignore").read_text("utf-8").splitlines() if l.strip() and not l.startswith("#")]


def skipped(rel):
    return rel.startswith(".git/") or any(fnmatch.fnmatch(rel, p) or rel.startswith(p.rstrip("*").rstrip("/") + "/") for p in ignore)


files = [(f, f.relative_to(ROOT).as_posix()) for f in sorted(ROOT.rglob("*")) if f.is_file()]
files = [(f, r) for f, r in files if not skipped(r)]
e = html.escape
repo = pkg.get("repository", {}).get("url", "")
types = sorted({pathlib.Path(r).suffix.lower() for _, r in files if pathlib.Path(r).suffix} | {".json", ".vsixmanifest"})
manifest = f'''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{e(pkg['name'])}" Version="{e(pkg['version'])}" Publisher="{e(pkg['publisher'])}" />
    <DisplayName>{e(pkg['displayName'])}</DisplayName>
    <Description xml:space="preserve">{e(pkg['description'])}</Description>
    <Tags>{e(",".join(pkg.get("keywords", [])))}</Tags>
    <Categories>{e(",".join(pkg.get("categories", [])))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{e(pkg['engines']['vscode'])}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="{e(repo)}" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free"/>
    </Properties>
    <License>extension/LICENSE.txt</License>
    <Icon>extension/{e(pkg['icon'])}</Icon>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/readme.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/{e(pkg['icon'])}" Addressable="true" />
  </Assets>
</PackageManifest>'''
content_types = '<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' + "".join(
    f'<Default Extension="{t}" ContentType="application/octet-stream"/>' for t in types) + "</Types>"
out = ROOT / f"{pkg['name']}-{pkg['version']}.vsix"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("extension.vsixmanifest", manifest)
    z.writestr("[Content_Types].xml", content_types)
    for f, rel in files:
        z.write(f, "extension/" + rel)
print(f"{out.name}: {len(files)} files, {out.stat().st_size // 1024} KB")
