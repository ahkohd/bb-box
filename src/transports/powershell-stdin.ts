export const STAGE_STALL_MS = 30_000;
export const WRITE_STALL_MS = 45_000;

export function copyStdinToFile(targetExpr: string, bytes: number, stallMs: number, errorPrefix: string, cleanup?: string): string {
  if (bytes === 0) return `[IO.File]::WriteAllBytes(${targetExpr},[byte[]]@())`;
  const stallSec = Math.max(1, Math.round(stallMs / 1000));
  const loop =
    `$rem=${bytes};while($rem -gt 0){$rt=$in.ReadAsync($buf,0,[Math]::Min($buf.Length,$rem));` +
    `if(-not $rt.Wait(${stallMs})){$why='no input arrived within ${stallSec} s';break};` +
    `$n=$rt.GetAwaiter().GetResult();if($n -le 0){$why='input ended after '+((${bytes})-$rem)+' of ${bytes} bytes';break};` +
    `$f.Write($buf,0,$n);$rem-=$n}`;
  const clean = cleanup ?? `if($f){Remove-Item -LiteralPath ${targetExpr} -Force -ErrorAction Ignore}`;
  const reason = "$e=$_.Exception;if($e.InnerException){$e=$e.InnerException};$why=$e.Message.TrimEnd('.')";
  return (
    `$f=$null;$in=[Console]::OpenStandardInput();$buf=New-Object byte[] 65536;$why=$null;` +
    `try{$f=[IO.File]::Create(${targetExpr});${loop};if(-not $why){$f.Flush()}}catch{${reason}}finally{if($f){try{$f.Close()}catch{if(-not $why){${reason}}}}};` +
    `if($why){${clean};[Console]::Error.WriteLine('${errorPrefix}'+$why+'.');[Console]::Error.Flush();[Environment]::Exit(1)}`
  );
}
