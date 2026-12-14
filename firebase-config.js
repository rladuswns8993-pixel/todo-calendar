// Firebase 콘솔 → 프로젝트 설정 → 내 앱(웹)에 나오는 firebaseConfig 값이에요.
// 이 값들은 비밀번호가 아니라 "어느 프로젝트에 연결할지" 알려주는 주소 정보라서 공개돼도 괜찮아요.
// 실제 데이터 보호는 firestore.rules(본인 로그인 계정만 읽고 쓰기)가 담당해요.
export const firebaseConfig = {
  apiKey: "AIzaSyCeBMZjlS9ptnn_u8-XmJOE7D5R9_d-IjE",
  authDomain: "todo-calendar-c630c.firebaseapp.com",
  projectId: "todo-calendar-c630c",
  storageBucket: "todo-calendar-c630c.firebasestorage.app",
  messagingSenderId: "866472519151",
  appId: "1:866472519151:web:b6c569009f122e87c4021a",
};

// 마스터(관리자) 계정의 사용자 UID — Firebase 콘솔 → Authentication → 사용자 목록의 "사용자 UID"와 같아야 해요.
// 화면에서 ☰ 메뉴를 보여줄지 정하는 데만 쓰고, 실제 권한은 firestore.rules 의 같은 값이 지켜요.
export const MASTER_UID = "tLc8qoEzcTSxD11PR3TcvtmTdbs2";

// 구글 캘린더로 보내기용 "OAuth 클라이언트 ID" — Google Cloud 콘솔 → API 및 서비스 → 사용자 인증 정보에서 만든 웹 클라이언트 ID예요.
// 이것도 비밀번호가 아니라 공개돼도 되는 앱 식별 값이에요. 비어 있으면 구글 캘린더 기능은 꺼져 있어요.
export const GOOGLE_CLIENT_ID = "";
