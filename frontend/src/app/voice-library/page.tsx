import { VoiceLibraryView } from "@/features/voice-library/VoiceLibraryView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function VoiceLibraryPage() {
  hideIfUnbacked("/voice-library");
  return <VoiceLibraryView />;
}
