import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SPEAKER_PHRASE } from "@/voice/speaker-lock";
import { deleteSpeakerSample, loadSpeakerSample, useSpeakerProfile } from "@/voice/speaker-profile";

export function SpeakerOptions({
  settings = false,
  enabled = true,
}: {
  settings?: boolean;
  enabled?: boolean;
}) {
  const { saved, replace, remember, notice } = useSpeakerProfile();
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    void loadSpeakerSample();
  }, []);
  if (!enabled && !saved && !notice) return null;
  return (
    <div className="space-y-2 text-xs leading-5 text-muted-foreground">
      {enabled && (
        <p>
          录入样本和聆听时检测到的语音会经 Relay 发给阿里云百炼，按用量计费。需要公网
          HTTPS。声纹可能误判。
        </p>
      )}
      {saved && (
        <div className="flex flex-wrap items-center gap-x-3">
          <span className="font-medium text-foreground">
            {replace ? "下次开启时重新录入" : "已在此浏览器保存录音"}
          </span>
          {enabled && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-10 px-1"
              onClick={() => {
                setConfirm(false);
                useSpeakerProfile.setState({ replace: !replace, notice: "" });
              }}
            >
              {replace ? "沿用原录音" : "重新录入"}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-10 px-1 text-destructive"
            onClick={() => {
              if (confirm) void deleteSpeakerSample();
              setConfirm(!confirm);
            }}
          >
            {confirm ? "确认删除本机录音" : "删除录音"}
          </Button>
          {confirm && (
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              取消
            </Button>
          )}
        </div>
      )}
      {enabled && (!saved || replace) && (
        <>
          {!settings && (
            <>
              <p>听到提示音后，请独自朗读</p>
              <p className="text-[15px] font-medium leading-6 text-balance text-foreground">
                {SPEAKER_PHRASE}
              </p>
              <p>第二次上升音表示可以说话，下降音表示需要重读。</p>
            </>
          )}
          {replace ? (
            <p>验证成功才会替换原录音。</p>
          ) : (
            <label className="flex min-h-10 cursor-pointer items-center gap-2 text-foreground">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={remember}
                onChange={(e) =>
                  useSpeakerProfile.setState({ remember: e.currentTarget.checked, notice: "" })
                }
              />
              在此浏览器保存录音，下次自动注册
            </label>
          )}
        </>
      )}
      {enabled && saved && !replace && <p>开启时自动提交已保存的录音，听到上升音后即可说话。</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
