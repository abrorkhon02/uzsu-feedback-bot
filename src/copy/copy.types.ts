export interface MemberDepartmentEntry {
  emoji: string;
  name: string;
  description: string;
}

export interface MemberDepartmentView {
  name: string;
  button: string;
  line: string;
}

export interface ChatSwitches {
  paused: boolean;
  quiet: boolean;
}

export interface TeamSwitches extends ChatSwitches {
  open: number;
}
