// Everything that makes this app "Bonita's" rather than any café's.
// Loaded before app.js. Stores and staff here are only the starting
// defaults -- edits made in the app's Settings screen are saved and win.
window.ORDER_LIST_SETTINGS = {
  stores: [
    { id:"cafe", name:"Café", icon:"☕" },
    { id:"dlc",  name:"DLC (Restaurant)", icon:"🍽️" }
  ],

  // Split per section (kitchen/bar), not shared -- Kitchen and Bar are
  // always different people.
  staff: function(){
    var cafeAll = ["Rosario", "Kim", "Daniel", "Greta", "Maria J", "Rahman"];
    var dlcAll = ["Yudi", "Yadira", "Jenny", "Rosada", "Santiago", "Zeljko"];
    return {
      cafe: { kitchen: cafeAll.slice(), bar: cafeAll.slice() },
      dlc: { kitchen: dlcAll.slice(), bar: dlcAll.slice() }
    };
  },

  // Which days each list orders on, as "store|section". Any list not named
  // here orders Wed + Sun. Day ids: mon tue wed thu fri sat sun.
  orderDays: {
    "dlc|bar": ["tue"]
  },

  // Firebase project the cloud backup and shared catalog/history live in.
  firebase: {
    apiKey: "AIzaSyBtYxo1KYuKrwM9i6CMtfA-voSMUmJdk4c",
    authDomain: "bonita-inventory.firebaseapp.com",
    projectId: "bonita-inventory",
    storageBucket: "bonita-inventory.firebasestorage.app",
    messagingSenderId: "410464479605",
    appId: "1:410464479605:web:60b7425f468140a9654b3c"
  }
};
